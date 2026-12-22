//! Mesh assembly and utility operators: `append_mesh`, `array_faces`, `fill_holes`, and `taper_faces`.

use std::collections::{HashMap, HashSet};

use crate::error::KernelError;
use crate::mesh::geom::{add, cross, dot, length, newell, normalize, scale, sub, Vec3};
use crate::mesh::rewrite::merge_flags;
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SHARP, NONE};

use super::primitives::Attribution;
use super::wave2::MAX_REPAIR_SITES;

/// Copy all live faces/vertices/attributes/channels/edge-flags from `source` into `dst`.
pub fn append_mesh(
    dst: &mut EditMesh,
    source: &EditMesh,
    translate: Vec3,
    attribution: Attribution,
) -> Result<usize, KernelError> {
    for c in translate {
        if !c.is_finite() {
            return Err(KernelError::invalid_value(
                "translate",
                "translate must be finite",
            ));
        }
    }
    let src_faces = source.faces();
    if src_faces.is_empty() {
        return Err(KernelError::precondition(
            "source",
            "appended mesh has no faces",
        ));
    }

    let mut v_map: Vec<i32> = vec![NONE; source.vertex_high_water as usize];
    for v in 0..source.vertex_high_water {
        if !source.is_vertex_alive(v) {
            continue;
        }
        let p = add(source.position(v), translate);
        let nv = dst.add_vertex(p[0], p[1], p[2])?;
        v_map[v as usize] = nv;
    }

    let tag_map: Vec<i32> = source
        .tag_names
        .iter()
        .map(|name| dst.tag_index(name, true))
        .collect();
    let mut mat_map: Vec<i32> = vec![NONE; source.material_names.len()];
    let mut label_map: Vec<i32> = if attribution.label == 0 {
        vec![NONE; source.label_names.len()]
    } else {
        Vec::new()
    };
    let mut role_map: Vec<i32> = if attribution.label == 0 {
        vec![NONE; source.role_names.len()]
    } else {
        Vec::new()
    };
    let part_role = if attribution.label != 0 {
        dst.name_index_role("part")
    } else {
        0
    };
    let patch_offset = dst.domain_patch_count();
    let src_patches = source.domain_patch_count();
    let active_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
        .into_iter()
        .filter(|&k| source.channels[k as usize].is_some())
        .collect();

    let mut mapped_loop: Vec<i32> = Vec::with_capacity(8);
    let mut from_halves: Vec<i32> = Vec::with_capacity(8);
    for &f in &src_faces {
        mapped_loop.clear();
        from_halves.clear();
        let start = source.f_half[f as usize];
        let mut h = start;
        loop {
            from_halves.push(h);
            mapped_loop.push(v_map[source.h_vert[h as usize] as usize]);
            h = source.h_next[h as usize];
            if h == start || h == NONE {
                break;
            }
        }
        let mat_idx = source.f_material[f as usize] as usize;
        let dst_mat = if let Some(slot) = mat_map.get_mut(mat_idx) {
            if *slot == NONE {
                let name = source
                    .material_names
                    .get(mat_idx)
                    .map(|s| s.as_str())
                    .unwrap_or("Default");
                *slot = dst.name_index_material(name);
            }
            *slot
        } else {
            0
        };
        let g = dst.add_face(&mapped_loop, dst_mat)?;
        dst.f_flags[g as usize] = source.f_flags[f as usize];

        if attribution.label != 0 {
            dst.f_label[g as usize] = attribution.label;
            dst.f_role[g as usize] = part_role;
        } else if source.f_label[f as usize] != 0 {
            let li = source.f_label[f as usize] as usize;
            let ri = source.f_role[f as usize] as usize;
            dst.f_label[g as usize] = if let Some(slot) = label_map.get_mut(li) {
                if *slot == NONE {
                    let name = source.label_names.get(li).map(|s| s.as_str()).unwrap_or("");
                    *slot = if name.is_empty() {
                        0
                    } else {
                        dst.name_index_label(name)
                    };
                }
                *slot
            } else {
                0
            };
            dst.f_role[g as usize] = if let Some(slot) = role_map.get_mut(ri) {
                if *slot == NONE {
                    let name = source.role_names.get(ri).map(|s| s.as_str()).unwrap_or("");
                    *slot = if name.is_empty() {
                        0
                    } else {
                        dst.name_index_role(name)
                    };
                }
                *slot
            } else {
                0
            };
        }

        for (ti, &dst_ti) in tag_map.iter().enumerate() {
            if source.has_tag(f, ti as i32) {
                dst.add_tag(g, dst_ti);
            }
        }
        if attribution.tag >= 0 {
            dst.add_tag(g, attribution.tag);
        }

        if !active_channels.is_empty() {
            let mut th = dst.f_half[g as usize];
            for &fh in &from_halves {
                for &kind in &active_channels {
                    if let Some(val) = source.corner(kind, fh) {
                        if kind == CornerChannelKind::Domain {
                            let remapped = [
                                (val[0].round() as i32 + patch_offset as i32) as f32,
                                val[1],
                                val[2],
                            ];
                            dst.set_corner(kind, th, &remapped);
                        } else {
                            dst.set_corner(kind, th, val);
                        }
                    }
                }
                th = dst.h_next[th as usize];
            }
        }
    }
    if src_patches > 0 {
        dst.patch_count = patch_offset + src_patches;
    }

    // Copy edge flags (EDGE_SHARP / EDGE_SEAM) directly over alive edges
    let edge_hw = (source.half_high_water / 2) as usize;
    for e in 0..edge_hw {
        let flags = source.e_flags[e];
        if flags == 0 {
            continue;
        }
        let a = source.h_vert[e * 2];
        let b = source.h_vert[e * 2 + 1];
        if a == NONE || b == NONE {
            continue;
        }
        let na = v_map[a as usize];
        let nb = v_map[b as usize];
        if na != NONE && nb != NONE {
            let th = dst.find_half(na, nb);
            if th != NONE {
                dst.e_flags[(th >> 1) as usize] |= flags;
            }
        }
    }

    Ok(src_faces.len())
}

#[derive(Debug, Clone, Copy)]
pub enum ArrayMode {
    Linear {
        count: u32,
        offset: Vec3,
    },
    Radial {
        count: u32,
        axis: Vec3,
        angle_deg: f64,
        center: Vec3,
    },
}

fn rotate_about_axis(p: Vec3, axis: Vec3, degrees: f64, center: Vec3) -> Vec3 {
    let rad = (degrees % 360.0).to_radians();
    let c = rad.cos();
    let s = rad.sin();
    let [x, y, z] = axis;
    let k = 1.0 - c;
    let d = sub(p, center);
    let rx = (c + x * x * k) * d[0] + (x * y * k - z * s) * d[1] + (x * z * k + y * s) * d[2];
    let ry = (y * x * k + z * s) * d[0] + (c + y * y * k) * d[1] + (y * z * k - x * s) * d[2];
    let rz = (z * x * k - y * s) * d[0] + (z * y * k + x * s) * d[1] + (c + z * z * k) * d[2];
    [rx + center[0], ry + center[1], rz + center[2]]
}

/// Duplicate selected faces in a linear or radial array, tagging copy `i` with `<prefix>:<i>`.
pub fn array_faces(
    mesh: &mut EditMesh,
    faces: &[i32],
    mode: ArrayMode,
    prefix: &str,
    attribution: Attribution,
) -> Result<usize, KernelError> {
    if faces.is_empty() {
        return Err(KernelError::selection_empty("faces", "no faces selected"));
    }
    let count = match mode {
        ArrayMode::Linear { count, .. } | ArrayMode::Radial { count, .. } => count,
    };
    if count < 2 {
        return Err(KernelError::invalid_value(
            "count",
            "array count must be >= 2",
        ));
    }

    // Collect original face data cleanly before mutating
    struct SavedFace {
        loop_verts: Vec<i32>,
        material: i32,
        label: i32,
        role: i32,
        flags: u8,
        tags: Vec<u32>,
        corners: Vec<Vec<(CornerChannelKind, Vec<f32>)>>,
    }

    let mut orig_verts: Vec<i32> = Vec::new();
    let mut seen_v: HashSet<i32> = HashSet::new();
    let mut saved: Vec<SavedFace> = Vec::with_capacity(faces.len());
    let mut saved_edges: Vec<(i32, i32, u8)> = Vec::new();

    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let lp = mesh.face_vertices(f);
        let halves = mesh.face_halves(f);
        for &v in &lp {
            if seen_v.insert(v) {
                orig_verts.push(v);
            }
        }
        for i in 0..lp.len() {
            let a = lp[i];
            let b = lp[(i + 1) % lp.len()];
            let h = mesh.find_half(a, b);
            if h != NONE {
                let ef = mesh.e_flags[(h >> 1) as usize];
                if ef != 0 {
                    saved_edges.push((a, b, ef));
                }
            }
        }
        let tw = mesh.tag_words;
        let tags = if tw > 0 {
            mesh.f_tags[(f as usize) * tw..(f as usize + 1) * tw].to_vec()
        } else {
            Vec::new()
        };
        let mut corners = Vec::with_capacity(halves.len());
        for &h in &halves {
            let mut list = Vec::new();
            for kind in CornerChannelKind::ALL {
                if let Some(val) = mesh.corner(kind, h) {
                    list.push((kind, val.to_vec()));
                }
            }
            corners.push(list);
        }
        saved.push(SavedFace {
            loop_verts: lp,
            material: mesh.f_material[f as usize],
            label: mesh.f_label[f as usize],
            role: mesh.f_role[f as usize],
            flags: mesh.f_flags[f as usize],
            tags,
            corners,
        });
    }

    let orig_pos: HashMap<i32, Vec3> = orig_verts.iter().map(|&v| (v, mesh.position(v))).collect();
    let copy_role = if attribution.label != 0 {
        mesh.name_index_role("copy")
    } else {
        0
    };

    // Tag copy 0 (original faces)
    let tag0 = mesh.tag_index(&format!("{prefix}:0"), true);
    for &f in faces {
        if mesh.is_face_alive(f) {
            mesh.add_tag(f, tag0);
            if attribution.tag >= 0 {
                mesh.add_tag(f, attribution.tag);
            }
        }
    }

    let mut total_added = 0usize;
    for i in 1..count {
        let tag_i = mesh.tag_index(&format!("{prefix}:{i}"), true);
        let mut v_map: HashMap<i32, i32> = HashMap::with_capacity(orig_verts.len());
        for &v in &orig_verts {
            let p = orig_pos[&v];
            let np = match mode {
                ArrayMode::Linear { offset, .. } => add(p, scale(offset, i as f64)),
                ArrayMode::Radial {
                    axis,
                    angle_deg,
                    center,
                    ..
                } => {
                    let u_axis = normalize(axis);
                    let step = if (angle_deg - 360.0).abs() < 1e-12 {
                        360.0 / (count as f64)
                    } else {
                        angle_deg / ((count - 1) as f64)
                    };
                    rotate_about_axis(p, u_axis, step * (i as f64), center)
                }
            };
            let nv = mesh.add_vertex(np[0], np[1], np[2])?;
            v_map.insert(v, nv);
        }

        for sf in &saved {
            let mapped: Vec<i32> = sf.loop_verts.iter().map(|v| v_map[v]).collect();
            let nf = mesh.add_face(&mapped, sf.material)?;
            mesh.f_flags[nf as usize] = sf.flags;
            if attribution.label != 0 {
                mesh.f_label[nf as usize] = attribution.label;
                mesh.f_role[nf as usize] = copy_role;
            } else {
                mesh.f_label[nf as usize] = sf.label;
                mesh.f_role[nf as usize] = sf.role;
            }
            let tw = mesh.tag_words;
            for w in 0..sf.tags.len().min(tw) {
                mesh.f_tags[(nf as usize) * tw + w] |= sf.tags[w];
            }
            mesh.add_tag(nf, tag_i);
            if attribution.tag >= 0 {
                mesh.add_tag(nf, attribution.tag);
            }
            let nhalves = mesh.face_halves(nf);
            for (ci, list) in sf.corners.iter().enumerate() {
                let th = nhalves[ci];
                for (kind, val) in list {
                    mesh.set_corner(*kind, th, val);
                }
            }
            total_added += 1;
        }

        for &(a, b, ef) in &saved_edges {
            let h = mesh.find_half(v_map[&a], v_map[&b]);
            if h != NONE {
                mesh.e_flags[(h >> 1) as usize] |= ef;
            }
        }
    }

    Ok(total_added)
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ArrayReport {
    pub moved: usize,
    pub copy: usize,
}

fn apply_placement(pl: &[f64], p: Vec3) -> Vec3 {
    [
        pl[0] * p[0] + pl[1] * p[1] + pl[2] * p[2] + pl[9],
        pl[3] * p[0] + pl[4] * p[1] + pl[5] * p[2] + pl[10],
        pl[6] * p[0] + pl[7] * p[1] + pl[8] * p[2] + pl[11],
    ]
}

fn is_identity_placement(pl: &[f64]) -> bool {
    pl[0] == 1.0
        && pl[1] == 0.0
        && pl[2] == 0.0
        && pl[3] == 0.0
        && pl[4] == 1.0
        && pl[5] == 0.0
        && pl[6] == 0.0
        && pl[7] == 0.0
        && pl[8] == 1.0
        && pl[9] == 0.0
        && pl[10] == 0.0
        && pl[11] == 0.0
}

/// Array selected faces using precomputed rigid placements (`count * 12` f64: row-major 3x3 + t).
pub fn array_faces_placements(
    mesh: &mut EditMesh,
    faces: &[i32],
    placements: &[f64],
    prefix: &str,
    attribution: Attribution,
) -> Result<ArrayReport, KernelError> {
    if faces.is_empty() {
        return Err(KernelError::selection_empty("faces", "no faces selected"));
    }
    if placements.is_empty() || placements.len() % 12 != 0 {
        return Err(KernelError::invalid_value(
            "placements",
            "placements must be a non-empty multiple of 12 finite numbers",
        ));
    }
    let count = placements.len() / 12;
    let first = &placements[0..12];
    let first_is_id = is_identity_placement(first);

    let face_set: HashSet<i32> = faces
        .iter()
        .copied()
        .filter(|&f| mesh.is_face_alive(f))
        .collect();
    if face_set.is_empty() {
        return Err(KernelError::selection_empty("faces", "no faces selected"));
    }

    if !first_is_id {
        let mut selected_verts: HashSet<i32> = HashSet::new();
        for &f in &face_set {
            for v in mesh.face_vertices(f) {
                selected_verts.insert(v);
            }
        }
        let mut shared: HashSet<i32> = HashSet::new();
        for f in mesh.faces() {
            if face_set.contains(&f) {
                continue;
            }
            for v in mesh.face_vertices(f) {
                if selected_verts.contains(&v) {
                    shared.insert(v);
                }
            }
        }
        if !shared.is_empty() {
            return Err(KernelError::precondition(
                "sharedVertices",
                format!("{}", shared.len()),
            ));
        }
    }

    struct SavedFace {
        loop_verts: Vec<i32>,
        material: i32,
        label: i32,
        role: i32,
        flags: u8,
        tags: Vec<u32>,
        corners: Vec<Vec<(CornerChannelKind, Vec<f32>)>>,
    }

    let mut orig_verts: Vec<i32> = Vec::new();
    let mut seen_v: HashSet<i32> = HashSet::new();
    let mut saved: Vec<SavedFace> = Vec::with_capacity(faces.len());
    let mut saved_edges: Vec<(i32, i32, u8)> = Vec::new();

    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let lp = mesh.face_vertices(f);
        let halves = mesh.face_halves(f);
        for &v in &lp {
            if seen_v.insert(v) {
                orig_verts.push(v);
            }
        }
        for i in 0..lp.len() {
            let a = lp[i];
            let b = lp[(i + 1) % lp.len()];
            let h = mesh.find_half(a, b);
            if h != NONE {
                let ef = mesh.e_flags[(h >> 1) as usize];
                if ef != 0 {
                    saved_edges.push((a, b, ef));
                }
            }
        }
        let tw = mesh.tag_words;
        let tags = if tw > 0 {
            mesh.f_tags[(f as usize) * tw..(f as usize + 1) * tw].to_vec()
        } else {
            Vec::new()
        };
        let mut corners = Vec::with_capacity(halves.len());
        for &h in &halves {
            let mut list = Vec::new();
            for kind in CornerChannelKind::ALL {
                if let Some(val) = mesh.corner(kind, h) {
                    list.push((kind, val.to_vec()));
                }
            }
            corners.push(list);
        }
        saved.push(SavedFace {
            loop_verts: lp,
            material: mesh.f_material[f as usize],
            label: mesh.f_label[f as usize],
            role: mesh.f_role[f as usize],
            flags: mesh.f_flags[f as usize],
            tags,
            corners,
        });
    }

    let orig_pos: HashMap<i32, Vec3> = orig_verts.iter().map(|&v| (v, mesh.position(v))).collect();
    let copy_role = if attribution.label != 0 {
        mesh.name_index_role("copy")
    } else {
        0
    };

    // Copy 0: move in place if non-identity, tag with prefix:0
    if !first_is_id {
        for &v in &orig_verts {
            let np = apply_placement(first, orig_pos[&v]);
            mesh.set_position(v, np[0], np[1], np[2]);
        }
    }
    let tag0 = mesh.tag_index(&format!("{prefix}:0"), true);
    for &f in faces {
        if mesh.is_face_alive(f) {
            mesh.add_tag(f, tag0);
            if attribution.tag >= 0 {
                mesh.add_tag(f, attribution.tag);
            }
        }
    }

    let moved = if first_is_id { 0 } else { saved.len() };
    let mut copy_count = 0usize;

    for i in 1..count {
        let pl = &placements[i * 12..(i + 1) * 12];
        let tag_i = mesh.tag_index(&format!("{prefix}:{i}"), true);
        let mut v_map: HashMap<i32, i32> = HashMap::with_capacity(orig_verts.len());
        for &v in &orig_verts {
            let np = apply_placement(pl, orig_pos[&v]);
            let nv = mesh.add_vertex(np[0], np[1], np[2])?;
            v_map.insert(v, nv);
        }

        for sf in &saved {
            let mapped: Vec<i32> = sf.loop_verts.iter().map(|v| v_map[v]).collect();
            let nf = mesh.add_face(&mapped, sf.material)?;
            mesh.f_flags[nf as usize] = sf.flags;
            if attribution.label != 0 {
                mesh.f_label[nf as usize] = attribution.label;
                mesh.f_role[nf as usize] = copy_role;
            } else {
                mesh.f_label[nf as usize] = sf.label;
                mesh.f_role[nf as usize] = sf.role;
            }
            let tw = mesh.tag_words;
            for w in 0..sf.tags.len().min(tw) {
                mesh.f_tags[(nf as usize) * tw + w] |= sf.tags[w];
            }
            mesh.add_tag(nf, tag_i);
            if attribution.tag >= 0 {
                mesh.add_tag(nf, attribution.tag);
            }
            let nhalves = mesh.face_halves(nf);
            for (ci, list) in sf.corners.iter().enumerate() {
                let th = nhalves[ci];
                for (kind, val) in list {
                    mesh.set_corner(*kind, th, val);
                }
            }
            copy_count += 1;
        }

        for &(a, b, ef) in &saved_edges {
            let h = mesh.find_half(v_map[&a], v_map[&b]);
            if h != NONE {
                let e = (h >> 1) as usize;
                mesh.e_flags[e] = merge_flags(mesh.e_flags[e], ef);
            }
        }
    }

    Ok(ArrayReport {
        moved,
        copy: copy_count,
    })
}

/// Append `count` rigidly placed copies of `source` into `dst`.
pub fn array_mesh_placements(
    dst: &mut EditMesh,
    source: &EditMesh,
    placements: &[f64],
    prefix: &str,
    attribution: Attribution,
) -> Result<ArrayReport, KernelError> {
    if placements.is_empty() || placements.len() % 12 != 0 {
        return Err(KernelError::invalid_value(
            "placements",
            "placements must be a non-empty multiple of 12 finite numbers",
        ));
    }
    let src_faces = source.faces();
    if src_faces.is_empty() {
        return Err(KernelError::no_effect(
            "source",
            "the appended mesh has faces",
        ));
    }
    let count = placements.len() / 12;

    let tag_map: Vec<i32> = source
        .tag_names
        .iter()
        .map(|name| dst.tag_index(name, true))
        .collect();
    let mat_map: Vec<i32> = source
        .material_names
        .iter()
        .map(|name| dst.name_index_material(name))
        .collect();
    let (label_map, role_map) = if attribution.label == 0 {
        let lm: Vec<i32> = source
            .label_names
            .iter()
            .enumerate()
            .map(|(i, name)| {
                if i == 0 {
                    0
                } else {
                    dst.name_index_label(name)
                }
            })
            .collect();
        let rm: Vec<i32> = source
            .role_names
            .iter()
            .enumerate()
            .map(|(i, name)| if i == 0 { 0 } else { dst.name_index_role(name) })
            .collect();
        (lm, rm)
    } else {
        (Vec::new(), Vec::new())
    };
    let copy_role = if attribution.label != 0 {
        dst.name_index_role("copy")
    } else {
        0
    };
    let active_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
        .into_iter()
        .filter(|&k| source.channels[k as usize].is_some())
        .collect();

    let base_patch_offset = dst.domain_patch_count();
    let src_patches = source.domain_patch_count();
    let mut copy_count = 0usize;
    let mut v_map: Vec<i32> = vec![NONE; source.vertex_high_water as usize];
    let mut mapped_loop: Vec<i32> = Vec::with_capacity(8);
    let mut from_halves: Vec<i32> = Vec::with_capacity(8);

    for i in 0..count {
        let pl = &placements[i * 12..(i + 1) * 12];
        let tag_i = dst.tag_index(&format!("{prefix}:{i}"), true);
        v_map.fill(NONE);
        for v in 0..source.vertex_high_water {
            if !source.is_vertex_alive(v) {
                continue;
            }
            let p = apply_placement(pl, source.position(v));
            let nv = dst.add_vertex(p[0], p[1], p[2])?;
            v_map[v as usize] = nv;
        }

        for &f in &src_faces {
            mapped_loop.clear();
            from_halves.clear();
            let start = source.f_half[f as usize];
            let mut h = start;
            loop {
                from_halves.push(h);
                mapped_loop.push(v_map[source.h_vert[h as usize] as usize]);
                h = source.h_next[h as usize];
                if h == start || h == NONE {
                    break;
                }
            }
            let mat_idx = source.f_material[f as usize] as usize;
            let dst_mat = mat_map.get(mat_idx).copied().unwrap_or(0);
            let g = dst.add_face(&mapped_loop, dst_mat)?;
            dst.f_flags[g as usize] = source.f_flags[f as usize];

            if attribution.label != 0 {
                dst.f_label[g as usize] = attribution.label;
                dst.f_role[g as usize] = copy_role;
            } else if source.f_label[f as usize] != 0 {
                let li = source.f_label[f as usize] as usize;
                let ri = source.f_role[f as usize] as usize;
                dst.f_label[g as usize] = label_map.get(li).copied().unwrap_or(0);
                dst.f_role[g as usize] = role_map.get(ri).copied().unwrap_or(0);
            }

            for (ti, &dst_ti) in tag_map.iter().enumerate() {
                if source.has_tag(f, ti as i32) {
                    dst.add_tag(g, dst_ti);
                }
            }
            dst.add_tag(g, tag_i);
            if attribution.tag >= 0 {
                dst.add_tag(g, attribution.tag);
            }

            if !active_channels.is_empty() {
                let copy_offset = base_patch_offset + (i as u32) * src_patches;
                let mut th = dst.f_half[g as usize];
                for &fh in &from_halves {
                    for &kind in &active_channels {
                        if let Some(val) = source.corner(kind, fh) {
                            if kind == CornerChannelKind::Domain {
                                let remapped = [
                                    (val[0].round() as i32 + copy_offset as i32) as f32,
                                    val[1],
                                    val[2],
                                ];
                                dst.set_corner(kind, th, &remapped);
                            } else {
                                dst.set_corner(kind, th, val);
                            }
                        }
                    }
                    th = dst.h_next[th as usize];
                }
            }
            copy_count += 1;
        }

        let edge_hw = (source.half_high_water / 2) as usize;
        for e in 0..edge_hw {
            let flags = source.e_flags[e];
            if flags == 0 {
                continue;
            }
            let a = source.h_vert[e * 2];
            let b = source.h_vert[e * 2 + 1];
            if a == NONE || b == NONE {
                continue;
            }
            let na = v_map[a as usize];
            let nb = v_map[b as usize];
            if na != NONE && nb != NONE {
                let th = dst.find_half(na, nb);
                if th != NONE {
                    let te = (th >> 1) as usize;
                    dst.e_flags[te] = merge_flags(dst.e_flags[te], flags);
                }
            }
        }
    }
    if src_patches > 0 {
        dst.patch_count = base_patch_offset + (count as u32) * src_patches;
    }

    Ok(ArrayReport {
        moved: 0,
        copy: copy_count,
    })
}

pub struct FillHolesReport {
    pub caps: usize,
    pub largest_loop: usize,
    pub nonplanar: usize,
    pub sites: Vec<([f64; 3], f64)>,
}

fn next_boundary_half(mesh: &EditMesh, h: i32) -> i32 {
    let mut out = h ^ 1;
    let limit = mesh.half_high_water.max(1) as usize;
    let mut steps = 0usize;
    while mesh.h_face[out as usize] != NONE && steps < limit {
        out = mesh.h_prev[out as usize] ^ 1;
        steps += 1;
    }
    out
}

fn trace_boundary_cycles(mesh: &EditMesh, first: i32) -> Vec<Vec<i32>> {
    let mut loops = Vec::new();
    let mut path: Vec<i32> = Vec::new();
    let mut at: HashMap<i32, usize> = HashMap::new();
    let mut h = first;
    let limit = mesh.half_high_water.max(1) as usize;
    for _ in 0..=limit {
        let v = mesh.h_vert[h as usize];
        if let Some(&seen) = at.get(&v) {
            let sub_loop: Vec<i32> = path.drain(seen..).collect();
            for &g in &sub_loop {
                at.remove(&mesh.h_vert[g as usize]);
            }
            loops.push(sub_loop);
        }
        at.insert(v, path.len());
        path.push(h);
        h = next_boundary_half(mesh, h);
        if h == first {
            break;
        }
    }
    if !path.is_empty() {
        loops.push(path);
    }
    loops
}

fn newell_deviation(points: &[Vec3]) -> ([f64; 3], f64) {
    let inv = 1.0 / (points.len().max(1) as f64);
    let mut at = [0.0f64; 3];
    for p in points {
        at[0] += p[0] * inv;
        at[1] += p[1] * inv;
        at[2] += p[2] * inv;
    }
    let n = normalize(newell(points));
    let mut dev = 0.0f64;
    for &p in points {
        dev = dev.max(dot(n, sub(p, at)).abs());
    }
    (at, dev)
}

/// Fill pre-traced boundary vertex loops (in free-half order) with sharp-rimmed n-gon caps.
pub fn fill_boundary_loops(
    mesh: &mut EditMesh,
    loops: &[Vec<i32>],
    material: Option<i32>,
    tolerance: f64,
    attribution: Attribution,
) -> Result<FillHolesReport, KernelError> {
    struct Plan {
        verts: Vec<i32>,
        rim: Vec<i32>,
        mat: i32,
    }
    let mut plans = Vec::with_capacity(loops.len());
    let mut largest_loop = 0usize;
    for lp in loops {
        if lp.len() < 3 {
            continue;
        }
        largest_loop = largest_loop.max(lp.len());
        let mut rim_faces = Vec::with_capacity(lp.len());
        let mut mat_set: HashSet<i32> = HashSet::new();
        for i in 0..lp.len() {
            let a = lp[i];
            let b = lp[(i + 1) % lp.len()];
            let th = mesh.find_half(b, a);
            if th != NONE {
                let rf = mesh.h_face[th as usize];
                if rf != NONE {
                    rim_faces.push(rf);
                    mat_set.insert(mesh.f_material[rf as usize]);
                }
            }
        }
        let mat = match material {
            Some(m) => m,
            None => {
                if mat_set.len() > 1 {
                    return Err(KernelError::invalid_value(
                        "material",
                        "the cap material is unambiguous",
                    ));
                }
                mat_set.into_iter().next().unwrap_or(0)
            }
        };
        plans.push(Plan {
            verts: lp.clone(),
            rim: rim_faces,
            mat,
        });
    }

    let cap_role = if attribution.label != 0 {
        mesh.name_index_role("cap")
    } else {
        0
    };
    let mut sites: Vec<([f64; 3], f64)> = Vec::with_capacity(plans.len());
    let mut nonplanar = 0usize;
    let mut created = 0usize;
    let np_limit = tolerance * 10.0;

    for plan in &plans {
        let f = mesh.add_face(&plan.verts, plan.mat)?;
        if attribution.label != 0 {
            mesh.f_label[f as usize] = attribution.label;
            mesh.f_role[f as usize] = cap_role;
        }
        let tw = mesh.tag_words;
        if !plan.rim.is_empty() && tw > 0 {
            for w in 0..tw {
                let mut mask = u32::MAX;
                for &rf in &plan.rim {
                    mask &= mesh.f_tags[(rf as usize) * tw + w];
                }
                mesh.f_tags[(f as usize) * tw + w] = mask;
            }
        }
        if attribution.tag >= 0 {
            mesh.add_tag(f, attribution.tag);
        }
        for h in mesh.face_halves(f) {
            let e = (h >> 1) as usize;
            mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SHARP);
        }
        let pts: Vec<Vec3> = plan.verts.iter().map(|&v| mesh.position(v)).collect();
        let site = newell_deviation(&pts);
        if site.1 > np_limit {
            nonplanar += 1;
        }
        sites.push(site);
        created += 1;
    }

    sites.sort_by(|(a_at, a_dev), (b_at, b_dev)| {
        b_dev
            .total_cmp(a_dev)
            .then_with(|| a_at[0].total_cmp(&b_at[0]))
            .then_with(|| a_at[1].total_cmp(&b_at[1]))
            .then_with(|| a_at[2].total_cmp(&b_at[2]))
    });
    sites.truncate(MAX_REPAIR_SITES);
    Ok(FillHolesReport {
        caps: created,
        largest_loop,
        nonplanar,
        sites,
    })
}

/// Trace every boundary cycle containing a selected boundary edge (splitting pinched vertices)
/// and close each loop with a sharp-rimmed n-gon cap.
pub fn fill_holes_report(
    mesh: &mut EditMesh,
    edges: &[i32],
    material: Option<i32>,
    tolerance: f64,
    attribution: Attribution,
) -> Result<FillHolesReport, KernelError> {
    if edges.is_empty() {
        return Err(KernelError::selection_empty("edges", "no edges selected"));
    }
    for &e in edges {
        if !mesh.is_edge_alive(e) || !mesh.is_boundary_edge(e) {
            return Err(KernelError::precondition(
                "edges",
                "fillHoles takes boundary edges",
            ));
        }
    }
    let wanted: HashSet<i32> = edges.iter().copied().collect();
    let mut sorted_edges: Vec<i32> = wanted.iter().copied().collect();
    sorted_edges.sort_unstable();
    let mut traced: HashSet<i32> = HashSet::new();
    let mut loops: Vec<Vec<i32>> = Vec::new();
    for e in sorted_edges {
        let first = if mesh.h_face[(e * 2) as usize] == NONE {
            e * 2
        } else {
            e * 2 + 1
        };
        if traced.contains(&first) {
            continue;
        }
        for cycle in trace_boundary_cycles(mesh, first) {
            for &h in &cycle {
                traced.insert(h);
            }
            if cycle.iter().any(|&h| wanted.contains(&(h >> 1))) {
                loops.push(cycle.iter().map(|&h| mesh.h_vert[h as usize]).collect());
            }
        }
    }
    fill_boundary_loops(mesh, &loops, material, tolerance, attribution)
}

/// Trace closed boundary loops from selected boundary edges and fill each loop with an n-gon cap.
pub fn fill_holes(
    mesh: &mut EditMesh,
    edges: &[i32],
    material: Option<i32>,
    attribution: Attribution,
) -> Result<usize, KernelError> {
    Ok(fill_holes_report(mesh, edges, material, 1e-5, attribution)?.caps)
}

/// Taper vertices of `faces` along `axis` (0=X,1=Y,2=Z), scaling axes in `scale_axes_mask`
/// from 1.0 at `range[0]` to `factor` at `range[1]` about `origin`.
pub fn taper_faces(
    mesh: &mut EditMesh,
    faces: &[i32],
    axis: u8,
    factor: f64,
    scale_axes_mask: u8,
    range: Option<[f64; 2]>,
    origin: Option<Vec3>,
) -> Result<usize, KernelError> {
    if faces.is_empty() {
        return Err(KernelError::selection_empty("faces", "no faces selected"));
    }
    if axis > 2 {
        return Err(KernelError::invalid_value(
            "axis",
            "axis must be 0, 1, or 2",
        ));
    }
    if !factor.is_finite() || factor <= 0.0 || (factor - 1.0).abs() < 1e-15 {
        return Err(KernelError::invalid_value(
            "factor",
            "factor must be positive and != 1",
        ));
    }
    let a = axis as usize;
    let mask = if scale_axes_mask == 0 {
        0b111 & !(1u8 << a)
    } else {
        scale_axes_mask
    };
    if (mask & (1u8 << a)) != 0 || (mask & 0b111) == 0 {
        return Err(KernelError::invalid_value(
            "axes",
            "axes must list perpendicular axes only",
        ));
    }

    let mut verts: Vec<i32> = Vec::new();
    let mut seen: HashSet<i32> = HashSet::new();
    let mut bmin = [f64::INFINITY; 3];
    let mut bmax = [f64::NEG_INFINITY; 3];
    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        for v in mesh.face_vertices(f) {
            if seen.insert(v) {
                verts.push(v);
                let p = mesh.position(v);
                for k in 0..3 {
                    bmin[k] = bmin[k].min(p[k]);
                    bmax[k] = bmax[k].max(p[k]);
                }
            }
        }
    }
    if verts.is_empty() {
        return Err(KernelError::selection_empty(
            "vertices",
            "no vertices selected",
        ));
    }
    let [r0, r1] = range.unwrap_or([bmin[a], bmax[a]]);
    let span = r1 - r0;
    if span.abs() <= 1e-12 {
        return Err(KernelError::degenerate(
            "range",
            "taper range has zero extent",
        ));
    }
    let orig = origin.unwrap_or([
        0.5 * (bmin[0] + bmax[0]),
        0.5 * (bmin[1] + bmax[1]),
        0.5 * (bmin[2] + bmax[2]),
    ]);

    for &v in &verts {
        let p = mesh.position(v);
        let t = ((p[a] - r0) / span).clamp(0.0, 1.0);
        let k = 1.0 + (factor - 1.0) * t;
        let mut q = p;
        for c in 0..3 {
            if (mask & (1u8 << c)) != 0 {
                q[c] = orig[c] + k * (p[c] - orig[c]);
            }
        }
        mesh.set_position(v, q[0], q[1], q[2]);
    }
    let _ = (cross, dot, length);
    Ok(verts.len())
}
