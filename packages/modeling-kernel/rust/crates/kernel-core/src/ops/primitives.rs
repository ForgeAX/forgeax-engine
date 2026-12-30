//! Procedural primitives, transforms, and attribute operations over `mesh::EditMesh`.

use std::collections::{HashMap, HashSet};

use crate::error::KernelError;
use crate::mesh::geom::{
    face_centroid, faces_volume_about, scale as vec_scale, sub, Vec3,
};
use crate::mesh::rewrite::merge_flags;
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, MAX_VERTICES, NONE};

#[derive(Debug, Clone, Copy)]
pub struct Attribution {
    pub label: i32,
    pub material: i32,
    pub tag: i32,
}

impl Default for Attribution {
    fn default() -> Self {
        Self {
            label: 0,
            material: 0,
            tag: -1,
        }
    }
}

pub fn add_attributed_faces(
    mesh: &mut EditMesh,
    loops: &[Vec<i32>],
    attr: Attribution,
    role: &str,
) -> Result<Vec<i32>, KernelError> {
    let role_idx = if attr.label == 0 {
        0
    } else {
        mesh.name_index_role(role)
    };
    let mut faces = Vec::with_capacity(loops.len());
    for lp in loops {
        let f = mesh.add_face(lp, attr.material)?;
        mesh.f_label[f as usize] = attr.label;
        mesh.f_role[f as usize] = role_idx;
        if attr.tag >= 0 {
            mesh.add_tag(f, attr.tag);
        }
        faces.push(f);
    }
    Ok(faces)
}

pub fn mark_role(mesh: &mut EditMesh, faces: &[i32], label: i32, role: &str) {
    if faces.is_empty() || label == 0 {
        return;
    }
    let role_idx = mesh.name_index_role(role);
    for &f in faces {
        mesh.f_label[f as usize] = label;
        mesh.f_role[f as usize] = role_idx;
    }
}

pub(crate) fn check_primitive_size(mesh: &EditMesh, vertices: u128) -> Result<(), KernelError> {
    if vertices > (MAX_VERTICES as usize - mesh.vertex_count()) as u128 {
        return Err(KernelError::work_budget(
            "segments",
            "the requested primitive exceeds the mesh vertex capacity",
        ));
    }
    Ok(())
}

/// Append a segmented axis-aligned box matching `@forgeax/engine-modeling`'s `appendBox`
/// vertex ordering, face winding, and topology 100%.
pub fn append_box(
    mesh: &mut EditMesh,
    size: [f64; 3],
    segments: [u32; 3],
    center: [f64; 3],
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    for (i, &s) in size.iter().enumerate() {
        if !s.is_finite() || s <= 0.0 {
            return Err(KernelError::invalid_value(
                format!("size[{i}]"),
                "must be finite and > 0",
            ));
        }
    }
    for (i, &n) in segments.iter().enumerate() {
        if n < 1 {
            return Err(KernelError::invalid_value(
                format!("segments[{i}]"),
                "must be >= 1",
            ));
        }
    }
    for (i, &c) in center.iter().enumerate() {
        if !c.is_finite() {
            return Err(KernelError::invalid_value(
                format!("center[{i}]"),
                "must be finite",
            ));
        }
    }

    let [sx, sy, sz] = size;
    let [cx, cy, cz] = center;
    let [nx, ny, nz] = segments;
    let [x, y, z] = segments.map(u128::from);
    let quads = 2 * (x * y + x * z + y * z);
    // A closed quadrangulated box has one edge per two corners and Euler characteristic 2.
    check_primitive_size(mesh, quads + 2)?;

    let mut grid: HashMap<(u32, u32, u32), i32> = HashMap::new();
    let mut vertex = |mesh: &mut EditMesh, i: u32, j: u32, k: u32| -> Result<i32, KernelError> {
        if let Some(&v) = grid.get(&(i, j, k)) {
            return Ok(v);
        }
        let v = mesh.add_vertex(
            cx + (i as f64 / nx as f64 - 0.5) * sx,
            cy + (j as f64 / ny as f64 - 0.5) * sy,
            cz + (k as f64 / nz as f64 - 0.5) * sz,
        )?;
        grid.insert((i, j, k), v);
        Ok(v)
    };

    let mut loops: Vec<Vec<i32>> = Vec::with_capacity(quads as usize);

    for j in 0..ny {
        for k in 0..nz {
            loops.push(vec![
                vertex(mesh, nx, j, k)?,
                vertex(mesh, nx, j + 1, k)?,
                vertex(mesh, nx, j + 1, k + 1)?,
                vertex(mesh, nx, j, k + 1)?,
            ]);
            loops.push(vec![
                vertex(mesh, 0, j, k)?,
                vertex(mesh, 0, j, k + 1)?,
                vertex(mesh, 0, j + 1, k + 1)?,
                vertex(mesh, 0, j + 1, k)?,
            ]);
        }
    }
    for i in 0..nx {
        for k in 0..nz {
            loops.push(vec![
                vertex(mesh, i, ny, k)?,
                vertex(mesh, i, ny, k + 1)?,
                vertex(mesh, i + 1, ny, k + 1)?,
                vertex(mesh, i + 1, ny, k)?,
            ]);
            loops.push(vec![
                vertex(mesh, i, 0, k)?,
                vertex(mesh, i + 1, 0, k)?,
                vertex(mesh, i + 1, 0, k + 1)?,
                vertex(mesh, i, 0, k + 1)?,
            ]);
        }
    }
    for i in 0..nx {
        for j in 0..ny {
            loops.push(vec![
                vertex(mesh, i, j, nz)?,
                vertex(mesh, i + 1, j, nz)?,
                vertex(mesh, i + 1, j + 1, nz)?,
                vertex(mesh, i, j + 1, nz)?,
            ]);
            loops.push(vec![
                vertex(mesh, i, j, 0)?,
                vertex(mesh, i, j + 1, 0)?,
                vertex(mesh, i + 1, j + 1, 0)?,
                vertex(mesh, i + 1, j, 0)?,
            ]);
        }
    }

    add_attributed_faces(mesh, &loops, attr, "face")
}

/// Append a quad grid in XY facing +Z.
pub fn append_plane(
    mesh: &mut EditMesh,
    width: f64,
    height: f64,
    nx: u32,
    ny: u32,
    center: [f64; 3],
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    if !width.is_finite() || width <= 0.0 || !height.is_finite() || height <= 0.0 {
        return Err(KernelError::invalid_value(
            "plane",
            "width and height must be > 0",
        ));
    }
    if nx < 1 || ny < 1 {
        return Err(KernelError::invalid_value("plane", "segments must be >= 1"));
    }
    if center.iter().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(
            "center",
            "must contain finite numbers",
        ));
    }
    let vertices = (u128::from(nx) + 1) * (u128::from(ny) + 1);
    check_primitive_size(mesh, vertices)?;
    let mut ids = Vec::with_capacity(vertices as usize);
    for j in 0..=ny {
        for i in 0..=nx {
            ids.push(mesh.add_vertex(
                center[0] + (i as f64 / nx as f64 - 0.5) * width,
                center[1] + (j as f64 / ny as f64 - 0.5) * height,
                center[2],
            )?);
        }
    }
    let at = |i: u32, j: u32| ids[(j * (nx + 1) + i) as usize];
    let mut loops = Vec::with_capacity((nx * ny) as usize);
    for j in 0..ny {
        for i in 0..nx {
            loops.push(vec![at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)]);
        }
    }
    add_attributed_faces(mesh, &loops, attr, "face")
}

fn unique_face_verts(mesh: &EditMesh, faces: &[i32]) -> Vec<i32> {
    let mut seen = HashSet::new();
    let mut verts = Vec::new();
    for &f in faces {
        for v in mesh.face_vertices(f) {
            if seen.insert(v) {
                verts.push(v);
            }
        }
    }
    verts
}

pub fn translate_faces(mesh: &mut EditMesh, faces: &[i32], delta: Vec3) -> Result<(), KernelError> {
    if !delta.iter().all(|c| c.is_finite()) {
        return Err(KernelError::invalid_value("delta", "must be finite"));
    }
    for v in unique_face_verts(mesh, faces) {
        let p = mesh.position(v);
        mesh.set_position(v, p[0] + delta[0], p[1] + delta[1], p[2] + delta[2]);
    }
    Ok(())
}

pub fn scale_faces(
    mesh: &mut EditMesh,
    faces: &[i32],
    factors: Vec3,
    pivot: Option<Vec3>,
) -> Result<(), KernelError> {
    if !factors.iter().all(|c| c.is_finite() && *c != 0.0) {
        return Err(KernelError::invalid_value(
            "scale",
            "factors must be finite and non-zero",
        ));
    }
    let origin = pivot.unwrap_or_else(|| {
        if faces.is_empty() {
            [0.0, 0.0, 0.0]
        } else {
            let mut sum = [0.0f64; 3];
            for &f in faces {
                let c = face_centroid(mesh, f);
                sum[0] += c[0];
                sum[1] += c[1];
                sum[2] += c[2];
            }
            vec_scale(sum, 1.0 / (faces.len() as f64))
        }
    });
    for v in unique_face_verts(mesh, faces) {
        let d = sub(mesh.position(v), origin);
        mesh.set_position(
            v,
            origin[0] + d[0] * factors[0],
            origin[1] + d[1] * factors[1],
            origin[2] + d[2] * factors[2],
        );
    }
    Ok(())
}

/// Rotate vertices of `faces` by `degrees` around axis (`0=x, 1=y, 2=z`) about `pivot`.
pub fn rotate_faces(
    mesh: &mut EditMesh,
    faces: &[i32],
    axis: u8,
    degrees: f64,
    pivot: Option<Vec3>,
) -> Result<(), KernelError> {
    if !degrees.is_finite() || axis > 2 {
        return Err(KernelError::invalid_value(
            "rotate",
            "axis must be 0..=2 and degrees finite",
        ));
    }
    let rad = degrees * std::f64::consts::PI / 180.0;
    let (s, c) = rad.sin_cos();
    let origin = pivot.unwrap_or([0.0, 0.0, 0.0]);
    for v in unique_face_verts(mesh, faces) {
        let d = sub(mesh.position(v), origin);
        let r = match axis {
            0 => [d[0], d[1] * c - d[2] * s, d[1] * s + d[2] * c],
            1 => [d[0] * c + d[2] * s, d[1], -d[0] * s + d[2] * c],
            _ => [d[0] * c - d[1] * s, d[0] * s + d[1] * c, d[2]],
        };
        mesh.set_position(v, origin[0] + r[0], origin[1] + r[1], origin[2] + r[2]);
    }
    Ok(())
}

pub fn tag_faces(mesh: &mut EditMesh, faces: &[i32], name: &str) -> Result<(), KernelError> {
    if name.trim().is_empty() {
        return Err(KernelError::invalid_value(
            "tag",
            "tag name must be non-empty",
        ));
    }
    let idx = mesh.tag_index(name, true);
    for &f in faces {
        if mesh.is_face_alive(f) {
            mesh.add_tag(f, idx);
        }
    }
    Ok(())
}

pub fn set_material_faces(
    mesh: &mut EditMesh,
    faces: &[i32],
    slot: &str,
) -> Result<(), KernelError> {
    if slot.trim().is_empty() {
        return Err(KernelError::invalid_value(
            "material",
            "slot name must be non-empty",
        ));
    }
    let idx = mesh.name_index_material(slot);
    for &f in faces {
        if mesh.is_face_alive(f) {
            mesh.f_material[f as usize] = idx;
        }
    }
    Ok(())
}

pub fn mark_edge_flags(mesh: &mut EditMesh, edges: &[i32], flag: u8, enable: bool) {
    for &e in edges {
        if mesh.is_edge_alive(e) {
            if enable {
                mesh.e_flags[e as usize] |= flag;
            } else {
                mesh.e_flags[e as usize] &= !flag;
            }
        }
    }
}

pub fn edge_flags_between(mesh: &EditMesh, a: i32, b: i32) -> u8 {
    let h = mesh.find_half(a, b);
    if h == NONE {
        0
    } else {
        mesh.e_flags[(h >> 1) as usize]
    }
}

pub fn set_edge_flags_between(mesh: &mut EditMesh, a: i32, b: i32, flags: u8) {
    let h = mesh.find_half(a, b);
    if h != NONE {
        mesh.e_flags[(h >> 1) as usize] = flags;
    }
}

pub fn planar_cap_uv(loop_2d: &[[f64; 2]]) -> Vec<[f32; 2]> {
    let mut area = 0.0;
    for i in 0..loop_2d.len() {
        let a = loop_2d[i];
        let b = loop_2d[(i + 1) % loop_2d.len()];
        area += a[0] * b[1] - b[0] * a[1];
    }
    let sign = if area < 0.0 { -1.0 } else { 1.0 };
    loop_2d
        .iter()
        .map(|&[x, y]| [(sign * x) as f32, y as f32])
        .collect()
}

pub struct RevolveReport {
    pub faces: Vec<i32>,
    pub side: usize,
    pub start_cap: usize,
    pub end_cap: usize,
}

/// Core revolved surface matching `@forgeax/engine-modeling`'s `revolveSurface`
/// (shared by `revolve`, `cylinder`, `cone`, `sphere`, and `torus`).
#[allow(clippy::too_many_arguments)]
pub fn revolve_surface_full(
    mesh: &mut EditMesh,
    raw_points: &[[f64; 2]],
    segments: u32,
    angle_deg: f64,
    start_angle_deg: f64,
    metric_uv: bool,
    side_role: &str,
    start_role: &str,
    end_role: &str,
    attr: Attribution,
    place: impl Fn(f64, f64, f64) -> Vec3,
) -> Result<RevolveReport, KernelError> {
    if raw_points.iter().any(|p| !p[0].is_finite() || !p[1].is_finite()) {
        return Err(KernelError::invalid_value(
            "points",
            "profile points must be finite",
        ));
    }
    if !(angle_deg.is_finite() && angle_deg > 0.0 && angle_deg <= 360.0) {
        return Err(KernelError::invalid_value(
            "angle",
            "angle is in degrees, within (0, 360]",
        ));
    }
    let first = raw_points.first().copied();
    let last = raw_points.last().copied();
    let is_loop = raw_points.len() > 2
        && first.is_some()
        && first == last;
    let profile: &[[f64; 2]] = if is_loop {
        &raw_points[..raw_points.len() - 1]
    } else {
        raw_points
    };
    let m = profile.len();
    if m < 2 {
        return Err(KernelError::invalid_value(
            "points",
            "points has at least 2 distinct points",
        ));
    }
    let wraps = if is_loop { m } else { m - 1 };
    for i in 0..wraps {
        if profile[i] == profile[(i + 1) % m] {
            return Err(KernelError::degenerate(
                "points",
                "consecutive points differ",
            ));
        }
    }
    for (j, &[r, _]) in profile.iter().enumerate() {
        let on_axis = r == 0.0;
        if r < 0.0 || (on_axis && (is_loop || (j > 0 && j < m - 1))) {
            return Err(KernelError::invalid_value(
                "points",
                "profile radii are >= 0 and only the first and last points of an open profile lie on the axis",
            ));
        }
    }
    if !is_loop && m == 2 && profile.iter().all(|p| p[0] == 0.0) {
        return Err(KernelError::degenerate(
            "points",
            "the profile has a point off the axis",
        ));
    }
    let full = (angle_deg - 360.0).abs() < 1e-12;
    let min_seg = if full { 3 } else { 1 };
    if segments < min_seg {
        return Err(KernelError::invalid_value(
            "segments",
            "revolve segments below minimum",
        ));
    }

    let n = segments as usize;
    let cols = if full { n } else { n + 1 };
    let est_verts: u128 = profile
        .iter()
        .map(|&[r, _]| if r == 0.0 { 1u128 } else { cols as u128 })
        .sum();
    check_primitive_size(mesh, est_verts)?;

    let mut ids: Vec<Vec<i32>> = Vec::with_capacity(m);
    let mut local_xy: HashMap<i32, [f64; 2]> = if metric_uv {
        HashMap::with_capacity(est_verts as usize)
    } else {
        HashMap::new()
    };
    for &[r, y] in profile {
        let count = if r == 0.0 { 1 } else { cols };
        let mut ring = Vec::with_capacity(count);
        for i in 0..count {
            let phi = ((start_angle_deg + ((i as f64) * angle_deg) / (n as f64))
                * std::f64::consts::PI)
                / 180.0;
            let lx = r * crate::dmath::sin(phi);
            let lz = r * crate::dmath::cos(phi);
            let p = place(lx, y, lz);
            let v = mesh.add_vertex(p[0], p[1], p[2])?;
            if metric_uv {
                local_xy.insert(v, [lx, lz]);
            }
            ring.push(v);
        }
        ids.push(ring);
    }

    let at = |j: usize, i: usize| -> i32 {
        let ring = &ids[j];
        if ring.len() == 1 {
            ring[0]
        } else {
            ring[i % cols]
        }
    };
    let is_cap = |j: usize, k: usize, axis_end: usize| -> bool {
        !is_loop
            && profile[axis_end][0] == 0.0
            && profile[j][1] == profile[k][1]
    };
    let spans = if is_loop { m } else { m - 1 };
    let cap_of = |j: usize| -> Option<u8> {
        if j == 0 && is_cap(j, 1, 0) {
            Some(0)
        } else if j + 1 == m - 1 && !is_loop && is_cap(j, j + 1, j + 1) {
            Some(1)
        } else {
            None
        }
    };

    let mut profile_v = Vec::with_capacity(spans + 1);
    profile_v.push(0.0f64);
    for j in 0..spans {
        let a = profile[j];
        let b = profile[(j + 1) % m];
        let step = if cap_of(j).is_none() {
            (b[0] - a[0]).hypot(b[1] - a[1])
        } else {
            0.0
        };
        profile_v.push(profile_v[j] + step);
    }
    let d_phi = angle_deg.to_radians() / (n as f64);
    let u_at = |j: usize, i: usize| -> f64 { profile[j][0] * (i as f64) * d_phi };

    let mut side_loops: Vec<Vec<i32>> = Vec::new();
    let mut side_uvs: Vec<Vec<[f32; 2]>> = Vec::new();
    let mut cap_defs: Vec<(u8, &str, Vec<i32>, usize)> = Vec::new();

    for j in 0..spans {
        let k = (j + 1) % m;
        if let Some(cap_kind) = cap_of(j) {
            if cap_kind == 0 {
                let mut rim: Vec<i32> = (0..cols).map(|i| at(k, cols - 1 - i)).collect();
                if full {
                    mesh.remove_vertex(at(j, 0));
                } else {
                    let mut lp = Vec::with_capacity(cols + 1);
                    lp.push(at(j, 0));
                    lp.append(&mut rim);
                    rim = lp;
                }
                cap_defs.push((0, start_role, rim, k));
            } else {
                let mut rim: Vec<i32> = (0..cols).map(|i| at(j, i)).collect();
                if full {
                    mesh.remove_vertex(at(k, 0));
                } else {
                    rim.push(at(k, 0));
                }
                cap_defs.push((1, end_role, rim, j));
            }
            continue;
        }
        let j_axis = profile[j][0] == 0.0;
        let k_axis = profile[k][0] == 0.0;
        let vj = profile_v[j];
        let vk = profile_v[j + 1];
        for i in 0..n {
            let a = at(j, i);
            let b = at(j, i + 1);
            let c = at(k, i + 1);
            let d = at(k, i);
            if j_axis {
                side_loops.push(vec![a, c, d]);
            } else if k_axis {
                side_loops.push(vec![a, b, c]);
            } else {
                side_loops.push(vec![a, b, c, d]);
            }
            if metric_uv {
                let ua0 = u_at(j, i);
                let ua1 = u_at(j, i + 1);
                let uk0 = u_at(k, i);
                let uk1 = u_at(k, i + 1);
                let uvs = if j_axis {
                    vec![
                        [((uk0 + uk1) * 0.5) as f32, vj as f32],
                        [uk1 as f32, vk as f32],
                        [uk0 as f32, vk as f32],
                    ]
                } else if k_axis {
                    vec![
                        [ua0 as f32, vj as f32],
                        [ua1 as f32, vj as f32],
                        [((ua0 + ua1) * 0.5) as f32, vk as f32],
                    ]
                } else {
                    vec![
                        [ua0 as f32, vj as f32],
                        [ua1 as f32, vj as f32],
                        [uk1 as f32, vk as f32],
                        [uk0 as f32, vk as f32],
                    ]
                };
                side_uvs.push(uvs);
            }
        }
    }

    let side_faces = add_attributed_faces(mesh, &side_loops, attr, side_role)?;
    let side_count = side_faces.len();
    let mut all_faces = side_faces.clone();
    let mut uv_faces = side_faces;
    let mut start_cap = 0usize;
    let mut end_cap = 0usize;

    for (cap_kind, role, lp, rim_row) in cap_defs {
        let cap_uv = if metric_uv {
            let pts: Vec<[f64; 2]> = lp
                .iter()
                .map(|v| local_xy.get(v).copied().unwrap_or([0.0, 0.0]))
                .collect();
            Some(planar_cap_uv(&pts))
        } else {
            None
        };
        let cf = add_attributed_faces(mesh, &[lp], attr, role)?;
        if cap_kind == 0 {
            start_cap += cf.len();
        } else {
            end_cap += cf.len();
        }
        all_faces.extend(&cf);
        if let Some(uvs) = cap_uv {
            uv_faces.extend(&cf);
            side_uvs.push(uvs);
        }
        let rim_count = if full { cols } else { cols - 1 };
        for i in 0..rim_count {
            let h = mesh.find_half(at(rim_row, i), at(rim_row, i + 1));
            if h != NONE {
                let e = (h >> 1) as usize;
                mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SHARP);
            }
        }
    }

    if metric_uv {
        for (f, uvs) in uv_faces.iter().zip(side_uvs.iter()) {
            for (h, uv) in mesh.face_halves(*f).into_iter().zip(uvs.iter()) {
                mesh.set_corner(CornerChannelKind::Uv0, h, uv);
            }
        }
        if full {
            for j in 0..spans {
                if cap_of(j).is_none() {
                    let h = mesh.find_half(at(j, 0), at((j + 1) % m, 0));
                    if h != NONE {
                        let e = (h >> 1) as usize;
                        mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SEAM);
                    }
                }
            }
            if is_loop {
                for i in 0..n {
                    let h = mesh.find_half(at(0, i), at(0, i + 1));
                    if h != NONE {
                        let e = (h >> 1) as usize;
                        mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SEAM);
                    }
                }
            }
        }
    }

    let closed = full && (is_loop || (profile[0][0] == 0.0 && profile[m - 1][0] == 0.0));
    if closed && !all_faces.is_empty() {
        let anchor = mesh.f_half[all_faces[0] as usize];
        let pivot = mesh.position(mesh.h_vert[anchor as usize]);
        let volume = faces_volume_about(mesh, all_faces.iter().copied(), pivot);
        if !(volume > 0.0) {
            return Err(KernelError::degenerate(
                "volume",
                "the closed surface faces outward (positive volume)",
            ));
        }
    }

    Ok(RevolveReport {
        faces: all_faces,
        side: side_count,
        start_cap,
        end_cap,
    })
}

/// Pre-sampled modulated revolution specification (callbacks sampled on the caller side).
#[derive(Debug, Clone, Copy)]
pub struct RevolveModulationSpec<'a> {
    /// Open or closed `[radius, y]` meridian profile (`first == last` closes it).
    pub points: &'a [[f64; 2]],
    pub segments: u32,
    /// Swept angle in degrees within `(0, 360]`.
    pub angle_deg: f64,
    /// Starting azimuth in degrees.
    pub start_angle_deg: f64,
    /// Optional row-major `[radius_scale, height_offset]` table of length `rows * cols`,
    /// where `rows` is the number of unique profile points and `cols` is `segments`
    /// (full 360 deg) or `segments + 1` (partial arc).
    pub modulation: Option<&'a [[f64; 2]]>,
    /// When `true` and the revolved surface is closed, reverse winding if signed volume is negative.
    pub outward_winding: bool,
    /// Optional crease angle in radians for marking sharp interior edges.
    pub crease_angle_rad: Option<f64>,
    /// Multiplier applied to metric `uv0` coordinates `[u_scale, v_scale]`.
    pub uv_scale: [f64; 2],
    pub center: Vec3,
}

/// Revolve a 2D meridian profile with an optional pre-sampled `[radius_scale, height_offset]`
/// table, optional outward-winding normalization, UV scaling, and crease-angle sharpening.
pub fn append_revolve_modulated(
    mesh: &mut EditMesh,
    spec: RevolveModulationSpec<'_>,
    attr: Attribution,
) -> Result<RevolveReport, KernelError> {
    if spec.points.iter().any(|p| !p[0].is_finite() || !p[1].is_finite()) {
        return Err(KernelError::invalid_value(
            "points",
            "profile points must be finite",
        ));
    }
    if !(spec.angle_deg.is_finite() && spec.angle_deg > 0.0 && spec.angle_deg <= 360.0) {
        return Err(KernelError::invalid_value(
            "angle",
            "angle is in degrees, within (0, 360]",
        ));
    }
    if !spec.start_angle_deg.is_finite()
        || spec.center.iter().any(|c| !c.is_finite())
        || spec.uv_scale.iter().any(|s| !s.is_finite() || *s <= 0.0)
    {
        return Err(KernelError::invalid_value(
            "revolve",
            "startAngle, center, and positive uvScale must be finite",
        ));
    }
    if let Some(ang) = spec.crease_angle_rad {
        if !ang.is_finite() || !(0.0..=std::f64::consts::PI).contains(&ang) {
            return Err(KernelError::invalid_value(
                "creaseAngleRad",
                "crease angle must be finite within [0, pi]",
            ));
        }
    }
    let is_loop = spec.points.len() > 2 && spec.points.first() == spec.points.last();
    let profile: &[[f64; 2]] = if is_loop {
        &spec.points[..spec.points.len() - 1]
    } else {
        spec.points
    };
    let m = profile.len();
    if m < 2 {
        return Err(KernelError::invalid_value(
            "points",
            "points has at least 2 distinct points",
        ));
    }
    let full = (spec.angle_deg - 360.0).abs() < 1e-12;
    let min_seg = if full { 3 } else { 1 };
    if spec.segments < min_seg {
        return Err(KernelError::invalid_value(
            "segments",
            "revolve segments below minimum",
        ));
    }
    let n = spec.segments as usize;
    let cols = if full { n } else { n + 1 };
    if let Some(table) = spec.modulation {
        let expected = m.checked_mul(cols).ok_or_else(|| {
            KernelError::work_budget("modulation", "modulation table dimensions overflow")
        })?;
        if table.len() != expected {
            return Err(KernelError::invalid_value(
                "modulation",
                format!("expected {expected} modulation entries ({m} x {cols})"),
            ));
        }
        if table.iter().any(|entry| {
            !entry[0].is_finite() || entry[0] < 0.0 || !entry[1].is_finite()
        }) {
            return Err(KernelError::invalid_value(
                "modulation",
                "radiusScale must be finite >= 0 and heightOffset finite",
            ));
        }
    }

    let eff = |j: usize, i: usize| -> [f64; 2] {
        let [r, y] = profile[j];
        match spec.modulation {
            Some(table) => {
                let [rs, ho] = table[j * cols + (i % cols)];
                [r * rs, y + ho]
            }
            None => [r, y],
        }
    };
    let row_is_pole = |j: usize| -> bool { (0..cols).all(|i| eff(j, i)[0] == 0.0) };
    let poles: Vec<bool> = (0..m).map(row_is_pole).collect();
    for (j, &is_pole) in poles.iter().enumerate() {
        if is_pole && (is_loop || (j > 0 && j < m - 1)) {
            return Err(KernelError::invalid_value(
                "points",
                "only open profile endpoints may lie on the revolve axis",
            ));
        }
    }
    if !is_loop && m == 2 && poles[0] && poles[1] {
        return Err(KernelError::degenerate(
            "points",
            "the profile has a point off the axis",
        ));
    }

    let est_verts: u128 = poles
        .iter()
        .map(|&p| if p { 1u128 } else { cols as u128 })
        .sum();
    check_primitive_size(mesh, est_verts)?;

    let mut ids: Vec<Vec<i32>> = Vec::with_capacity(m);
    let mut local_xy: HashMap<i32, [f64; 2]> = HashMap::with_capacity(est_verts as usize);
    for j in 0..m {
        let count = if poles[j] { 1 } else { cols };
        let mut ring = Vec::with_capacity(count);
        for i in 0..count {
            let [r, y] = eff(j, i);
            let phi = (spec.start_angle_deg + (i as f64) * spec.angle_deg / (n as f64)).to_radians();
            let lx = r * crate::dmath::sin(phi);
            let lz = r * crate::dmath::cos(phi);
            let v = mesh.add_vertex(lx + spec.center[0], y + spec.center[1], lz + spec.center[2])?;
            local_xy.insert(v, [lx, lz]);
            ring.push(v);
        }
        ids.push(ring);
    }

    let at = |j: usize, i: usize| -> i32 {
        let ring = &ids[j];
        if ring.len() == 1 {
            ring[0]
        } else {
            ring[i % cols]
        }
    };
    let spans = if is_loop { m } else { m - 1 };
    let cap_of = |j: usize| -> Option<u8> {
        if j == 0 && !is_loop && poles[0] && (0..cols).all(|i| eff(0, i)[1] == eff(1, i)[1]) {
            Some(0)
        } else if j + 1 == m - 1
            && !is_loop
            && poles[m - 1]
            && (0..cols).all(|i| eff(j, i)[1] == eff(m - 1, i)[1])
        {
            Some(1)
        } else {
            None
        }
    };

    let mut profile_v = Vec::with_capacity(spans + 1);
    profile_v.push(0.0f64);
    for j in 0..spans {
        let a = eff(j, 0);
        let b = eff((j + 1) % m, 0);
        let step = if cap_of(j).is_none() {
            (b[0] - a[0]).hypot(b[1] - a[1])
        } else {
            0.0
        };
        profile_v.push(profile_v[j] + step);
    }
    let d_phi = spec.angle_deg.to_radians() / (n as f64);
    let [su, sv] = spec.uv_scale;
    let u_at = |j: usize, i: usize| -> f64 { eff(j, i)[0] * (i as f64) * d_phi * su };

    let mut side_loops: Vec<Vec<i32>> = Vec::new();
    let mut side_uvs: Vec<Vec<[f32; 2]>> = Vec::new();
    let mut cap_defs: Vec<(u8, &str, Vec<i32>, usize)> = Vec::new();
    for j in 0..spans {
        let k = (j + 1) % m;
        if let Some(cap_kind) = cap_of(j) {
            if cap_kind == 0 {
                let mut rim: Vec<i32> = (0..cols).map(|i| at(k, cols - 1 - i)).collect();
                if full {
                    mesh.remove_vertex(at(j, 0));
                } else {
                    let mut lp = Vec::with_capacity(cols + 1);
                    lp.push(at(j, 0));
                    lp.append(&mut rim);
                    rim = lp;
                }
                cap_defs.push((0, "bottom", rim, k));
            } else {
                let mut rim: Vec<i32> = (0..cols).map(|i| at(j, i)).collect();
                if full {
                    mesh.remove_vertex(at(k, 0));
                } else {
                    rim.push(at(k, 0));
                }
                cap_defs.push((1, "top", rim, j));
            }
            continue;
        }
        let j_pole = poles[j];
        let k_pole = poles[k];
        let vj = profile_v[j] * sv;
        let vk = profile_v[j + 1] * sv;
        for i in 0..n {
            let a = at(j, i);
            let b = at(j, i + 1);
            let c = at(k, i + 1);
            let d = at(k, i);
            if j_pole {
                side_loops.push(vec![a, c, d]);
                side_uvs.push(vec![
                    [((u_at(k, i) + u_at(k, i + 1)) * 0.5) as f32, vj as f32],
                    [u_at(k, i + 1) as f32, vk as f32],
                    [u_at(k, i) as f32, vk as f32],
                ]);
            } else if k_pole {
                side_loops.push(vec![a, b, c]);
                side_uvs.push(vec![
                    [u_at(j, i) as f32, vj as f32],
                    [u_at(j, i + 1) as f32, vj as f32],
                    [((u_at(j, i) + u_at(j, i + 1)) * 0.5) as f32, vk as f32],
                ]);
            } else {
                side_loops.push(vec![a, b, c, d]);
                side_uvs.push(vec![
                    [u_at(j, i) as f32, vj as f32],
                    [u_at(j, i + 1) as f32, vj as f32],
                    [u_at(k, i + 1) as f32, vk as f32],
                    [u_at(k, i) as f32, vk as f32],
                ]);
            }
        }
    }

    let closed = full && (is_loop || (poles[0] && poles[m - 1]));
    let mut flip_winding = false;
    if closed && spec.outward_winding && (!side_loops.is_empty() || !cap_defs.is_empty()) {
        let pivot = side_loops
            .first()
            .and_then(|lp| lp.first().copied())
            .or_else(|| cap_defs.first().and_then(|d| d.2.first().copied()))
            .map(|v| mesh.position(v))
            .unwrap_or([0.0; 3]);
        let mut vol = 0.0;
        for lp in side_loops.iter().chain(cap_defs.iter().map(|d| &d.2)) {
            if lp.len() < 3 {
                continue;
            }
            let p0 = sub(mesh.position(lp[0]), pivot);
            for w in lp[1..].windows(2) {
                let pa = sub(mesh.position(w[0]), pivot);
                let pb = sub(mesh.position(w[1]), pivot);
                vol += crate::mesh::geom::dot(p0, crate::mesh::geom::cross(pa, pb)) / 6.0;
            }
        }
        if vol < 0.0 {
            flip_winding = true;
            for lp in &mut side_loops {
                lp.reverse();
            }
            for uvs in &mut side_uvs {
                uvs.reverse();
            }
            for (_, _, lp, _) in &mut cap_defs {
                lp.reverse();
            }
        }
    }

    let side_faces = add_attributed_faces(mesh, &side_loops, attr, "side")?;
    let side_count = side_faces.len();
    let mut all_faces = side_faces.clone();
    let mut uv_faces = side_faces;
    let mut start_cap = 0usize;
    let mut end_cap = 0usize;
    for (cap_kind, role, lp, rim_row) in cap_defs {
        let pts: Vec<[f64; 2]> = lp
            .iter()
            .map(|v| local_xy.get(v).copied().unwrap_or([0.0, 0.0]))
            .collect();
        let cap_uv: Vec<[f32; 2]> = planar_cap_uv(&pts)
            .into_iter()
            .map(|[u, v]| [u * su as f32, v * sv as f32])
            .collect();
        let cf = add_attributed_faces(mesh, &[lp], attr, role)?;
        if cap_kind == 0 {
            start_cap += cf.len();
        } else {
            end_cap += cf.len();
        }
        all_faces.extend(&cf);
        uv_faces.extend(&cf);
        side_uvs.push(cap_uv);
        let rim_count = if full { cols } else { cols - 1 };
        for i in 0..rim_count {
            let h = mesh.find_half(at(rim_row, i), at(rim_row, i + 1));
            if h != NONE {
                let e = (h >> 1) as usize;
                mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SHARP);
            }
        }
    }

    for (f, uvs) in uv_faces.iter().zip(side_uvs.iter()) {
        for (h, uv) in mesh.face_halves(*f).into_iter().zip(uvs.iter()) {
            mesh.set_corner(CornerChannelKind::Uv0, h, uv);
        }
    }
    if full {
        for j in 0..spans {
            if cap_of(j).is_none() {
                let h = mesh.find_half(at(j, 0), at((j + 1) % m, 0));
                if h != NONE {
                    let e = (h >> 1) as usize;
                    mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SEAM);
                }
            }
        }
        if is_loop {
            for i in 0..n {
                let h = mesh.find_half(at(0, i), at(0, i + 1));
                if h != NONE {
                    let e = (h >> 1) as usize;
                    mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SEAM);
                }
            }
        }
    }
    if let Some(crease) = spec.crease_angle_rad {
        let cos_thresh = crease.cos();
        for &f in &all_faces {
            let nf = crate::mesh::geom::face_normal(mesh, f);
            for h in mesh.face_halves(f) {
                let twin = h ^ 1;
                let tf = mesh.h_face[twin as usize];
                if tf != NONE && tf > f {
                    let nt = crate::mesh::geom::face_normal(mesh, tf);
                    if crate::mesh::geom::dot(nf, nt) < cos_thresh {
                        let e = (h >> 1) as usize;
                        mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SHARP);
                    }
                }
            }
        }
    }
    if closed && !all_faces.is_empty() && !flip_winding {
        let anchor = mesh.f_half[all_faces[0] as usize];
        let pivot = mesh.position(mesh.h_vert[anchor as usize]);
        let volume = faces_volume_about(mesh, all_faces.iter().copied(), pivot);
        if !(volume > 0.0) {
            return Err(KernelError::degenerate(
                "volume",
                "the closed surface faces outward (positive volume)",
            ));
        }
    }
    Ok(RevolveReport {
        faces: all_faces,
        side: side_count,
        start_cap,
        end_cap,
    })
}

fn revolve_surface(
    mesh: &mut EditMesh,
    raw_points: &[[f64; 2]],
    segments: u32,
    angle_deg: f64,
    start_angle_deg: f64,
    side_role: &str,
    start_role: &str,
    end_role: &str,
    attr: Attribution,
    place: impl Fn(f64, f64, f64) -> Vec3,
) -> Result<Vec<i32>, KernelError> {
    Ok(revolve_surface_full(
        mesh,
        raw_points,
        segments,
        angle_deg,
        start_angle_deg,
        false,
        side_role,
        start_role,
        end_role,
        attr,
        place,
    )?
    .faces)
}

pub fn append_revolve(
    mesh: &mut EditMesh,
    points: &[[f64; 2]],
    segments: u32,
    angle_deg: f64,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    Ok(revolve_surface_full(
        mesh,
        points,
        segments,
        angle_deg,
        0.0,
        true,
        "side",
        "bottom",
        "top",
        attr,
        |x, y, z| [x, y, z],
    )?
    .faces)
}

pub fn append_cylinder(
    mesh: &mut EditMesh,
    radius_top: f64,
    radius_bottom: f64,
    height: f64,
    radial_segments: u32,
    height_segments: u32,
    open_ended: bool,
    center: Vec3,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    if !radius_top.is_finite()
        || !radius_bottom.is_finite()
        || radius_top < 0.0
        || radius_bottom < 0.0
        || (radius_top == 0.0 && radius_bottom == 0.0)
    {
        return Err(KernelError::invalid_value(
            "radius",
            "cylinder radii must be finite and >= 0 with at least one > 0",
        ));
    }
    if !height.is_finite() || !(height > 0.0) {
        return Err(KernelError::invalid_value(
            "height",
            "cylinder height must be finite and > 0",
        ));
    }
    if center.iter().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(
            "center",
            "cylinder center must be finite",
        ));
    }
    if radial_segments < 3 {
        return Err(KernelError::invalid_value(
            "radialSegments",
            "cylinder radial segments must be >= 3",
        ));
    }
    if height_segments < 1 {
        return Err(KernelError::invalid_value(
            "heightSegments",
            "cylinder height segments must be >= 1",
        ));
    }
    let rows = height_segments;
    check_primitive_size(mesh, (u128::from(rows) + 1) * u128::from(radial_segments))?;
    let half = 0.5 * height;
    let mut profile: Vec<[f64; 2]> = Vec::new();
    let caps = !open_ended;
    if caps && radius_bottom > 0.0 {
        profile.push([0.0, -half]);
    }
    for k in 0..=rows {
        let t = (k as f64) / (rows as f64);
        let r = if k == 0 {
            radius_bottom
        } else if k == rows {
            radius_top
        } else {
            radius_bottom + (radius_top - radius_bottom) * t
        };
        let y = if k == rows { half } else { -half + height * t };
        profile.push([r, y]);
    }
    if caps && radius_top > 0.0 {
        profile.push([0.0, half]);
    }
    revolve_surface(
        mesh,
        &profile,
        radial_segments,
        360.0,
        0.0,
        "side",
        "bottom",
        "top",
        attr,
        |x, y, z| [x + center[0], y + center[1], z + center[2]],
    )
}

pub fn append_sphere(
    mesh: &mut EditMesh,
    radius: f64,
    width_segments: u32,
    height_segments: u32,
    center: Vec3,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    if !radius.is_finite() || !(radius > 0.0) {
        return Err(KernelError::invalid_value(
            "radius",
            "sphere radius must be finite and > 0",
        ));
    }
    if center.iter().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(
            "center",
            "sphere center must be finite",
        ));
    }
    if width_segments < 3 {
        return Err(KernelError::invalid_value(
            "widthSegments",
            "sphere width segments must be >= 3",
        ));
    }
    if height_segments < 2 {
        return Err(KernelError::invalid_value(
            "heightSegments",
            "sphere height segments must be >= 2",
        ));
    }
    let h = height_segments;
    check_primitive_size(
        mesh,
        (u128::from(h) - 1) * u128::from(width_segments) + 2,
    )?;
    let mut profile: Vec<[f64; 2]> = Vec::with_capacity((h + 1) as usize);
    profile.push([0.0, -radius]);
    for k in 1..h {
        let theta = std::f64::consts::PI * (k as f64) / (h as f64);
        profile.push([radius * theta.sin(), -radius * theta.cos()]);
    }
    profile.push([0.0, radius]);
    revolve_surface(
        mesh,
        &profile,
        width_segments,
        360.0,
        0.0,
        "face",
        "face",
        "face",
        attr,
        |x, y, z| [x + center[0], y + center[1], z + center[2]],
    )
}

/// Minimum full-circle segment count whose chord sagitta stays within `tolerance`,
/// matching `packages/modeling/src/geom.ts::segmentsFor` (`atan2` form for cross-realm parity).
pub fn segments_for_chord(
    radius: f64,
    tolerance: f64,
    minimum: u32,
) -> Result<u32, KernelError> {
    if !radius.is_finite() || radius <= 0.0 {
        return Err(KernelError::invalid_value(
            "radius",
            "radius must be finite and > 0",
        ));
    }
    if !tolerance.is_finite() || tolerance <= 0.0 || tolerance >= 2.0 * radius {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance must be finite, > 0, and < 2 * radius",
        ));
    }
    let e = tolerance / radius;
    let step = crate::dmath::atan2((e * (2.0 - e)).sqrt(), 1.0 - e);
    if !step.is_finite() || step <= 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance is too small for finite segment count",
        ));
    }
    let raw = (std::f64::consts::PI / step).ceil();
    if !raw.is_finite() || raw > u32::MAX as f64 {
        return Err(KernelError::work_budget(
            "tolerance",
            "requested chord tolerance exceeds u32 segment capacity",
        ));
    }
    Ok((raw as u32).max(minimum.max(1)))
}

/// Canonical torus specification with unambiguous ring vs tube cross-section names.
#[derive(Debug, Clone, Copy)]
pub struct TorusSpec {
    /// Distance from the torus center to the middle of the tube (`> minor_radius`).
    pub major_radius: f64,
    /// Tube cross-section radius (`0 < minor_radius < major_radius`).
    pub minor_radius: f64,
    /// Segments around the major ring path (`>= 3` for full 360 deg, `>= 1` for partial arcs).
    pub ring_segments: u32,
    /// Segments around the minor tube cross-section (`>= 3`).
    pub section_segments: u32,
    /// Swept major ring angle in degrees within `(0, 360]`.
    pub angle_deg: f64,
    pub center: Vec3,
}

/// Append a torus using unambiguous `ring_segments` (major ring) and `section_segments`
/// (minor tube cross-section) naming.
pub fn append_torus_named(
    mesh: &mut EditMesh,
    spec: TorusSpec,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    append_torus(
        mesh,
        spec.major_radius,
        spec.minor_radius,
        spec.section_segments,
        spec.ring_segments,
        spec.angle_deg,
        spec.center,
        attr,
    )
}

/// Append a torus.
///
/// Legacy parameter mapping (preserved without silently swapping axes):
/// - `radial_segments`: minor tube cross-section segments (`section_segments`).
/// - `tubular_segments`: major ring segments (`ring_segments`).
///
/// Prefer [`append_torus_named`] with [`TorusSpec`] for new callers.
pub fn append_torus(
    mesh: &mut EditMesh,
    radius: f64,
    tube: f64,
    radial_segments: u32,
    tubular_segments: u32,
    angle_deg: f64,
    center: Vec3,
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    if !radius.is_finite()
        || !tube.is_finite()
        || !(radius > 0.0)
        || !(tube > 0.0)
        || tube >= radius
    {
        return Err(KernelError::invalid_value(
            "torus",
            "finite 0 < tube < radius required",
        ));
    }
    if !angle_deg.is_finite() || angle_deg <= 0.0 || angle_deg > 360.0 {
        return Err(KernelError::invalid_value(
            "angle",
            "angle is in degrees, within (0, 360]",
        ));
    }
    if center.iter().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(
            "center",
            "torus center must be finite",
        ));
    }
    if radial_segments < 3 {
        return Err(KernelError::invalid_value(
            "radialSegments",
            "torus radial segments must be >= 3",
        ));
    }
    let min_tubular = if (angle_deg - 360.0).abs() < 1e-12 {
        3
    } else {
        1
    };
    if tubular_segments < min_tubular {
        return Err(KernelError::invalid_value(
            "tubularSegments",
            "torus tubular segments below minimum",
        ));
    }
    let rs = radial_segments;
    let cols = if min_tubular == 3 {
        u128::from(tubular_segments)
    } else {
        u128::from(tubular_segments) + 1
    };
    check_primitive_size(mesh, u128::from(rs) * cols)?;
    let mut profile: Vec<[f64; 2]> = Vec::with_capacity((rs + 1) as usize);
    for k in 0..rs {
        let v = std::f64::consts::TAU * (k as f64) / (rs as f64);
        profile.push([radius + tube * v.cos(), tube * v.sin()]);
    }
    profile.push(profile[0]);
    revolve_surface(
        mesh,
        &profile,
        tubular_segments,
        angle_deg,
        90.0,
        "face",
        "face",
        "face",
        attr,
        // Rotate +Y revolve axis onto +Z: (x, y, z) -> (x, -z, y)
        |x, y, z| [x + center[0], -z + center[1], y + center[2]],
    )
}
