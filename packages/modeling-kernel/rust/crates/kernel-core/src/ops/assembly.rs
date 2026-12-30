//! Mesh assembly and utility operators: `append_mesh`, `array_faces`, `fill_holes`, and `taper_faces`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Range;
use std::sync::Arc;

use crate::error::KernelError;
use crate::geometry::layout::{AttributeFormat, AttributeKind, VertexLayoutSpec};
use crate::geometry::staging::{
    BuiltMesh, ChannelBuffer, IndexOutput, OutputMode, PrimitiveTopology, SubmeshOutput,
};
use crate::mesh::geom::{add, cross, dot, length, newell, normalize, scale, sub, Vec3};
use crate::mesh::rewrite::{merge_flags, set_edge_intent_flag, with_crease};
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, NONE};
use crate::query::export_mesh::{
    export_mesh, ExportMeshOptions, ExportMeshOutput, MissingUvPolicy, NormalMode, NormalShading,
    NormalSplit,
};
use crate::selector::{
    part_tag_name, resolve_selector_with_context, validate_node, validate_part_name, Cardinality,
    Domain, Inclusion, PartAliases, SelectorNode,
};

use super::primitives::Attribution;
use super::shapes::lift_mesh_asset;
use super::soft::{transform_vertices_plain, WeightedTransform};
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
                let te = (th >> 1) as usize;
                dst.e_flags[te] = merge_flags(dst.e_flags[te], flags);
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
                let e = (h >> 1) as usize;
                mesh.e_flags[e] = merge_flags(mesh.e_flags[e], ef);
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

// ---------------------------------------------------------------------------
// P1-01: Part assembly, immutable policy overrides, import/lift, local affine
// ---------------------------------------------------------------------------

/// Shading strategy for per-part or per-selection export normal overrides.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum NormalPolicyMode {
    Flat,
    Smooth,
    Weighted,
    AutoSmooth { angle_deg: f64 },
}

/// Immutable normal-export policy carried with assembly parts and selection overrides.
#[derive(Debug, Clone, PartialEq)]
pub struct NormalPolicy {
    pub mode: NormalPolicyMode,
    pub sharp_angle_deg: Option<f64>,
    pub bevel_borrow_deg: Option<f64>,
    pub split_seams: bool,
}

impl Default for NormalPolicy {
    fn default() -> Self {
        Self {
            mode: NormalPolicyMode::Smooth,
            sharp_angle_deg: None,
            bevel_borrow_deg: None,
            split_seams: false,
        }
    }
}

impl NormalPolicy {
    pub fn flat() -> Self {
        Self {
            mode: NormalPolicyMode::Flat,
            sharp_angle_deg: None,
            bevel_borrow_deg: None,
            split_seams: false,
        }
    }

    pub fn smooth(sharp_angle_deg: Option<f64>) -> Self {
        Self {
            mode: NormalPolicyMode::Smooth,
            sharp_angle_deg,
            bevel_borrow_deg: None,
            split_seams: false,
        }
    }

    pub fn weighted(bevel_borrow_deg: Option<f64>, sharp_angle_deg: Option<f64>) -> Self {
        Self {
            mode: NormalPolicyMode::Weighted,
            sharp_angle_deg,
            bevel_borrow_deg,
            split_seams: false,
        }
    }

    pub fn auto_smooth(angle_deg: f64) -> Self {
        Self {
            mode: NormalPolicyMode::AutoSmooth { angle_deg },
            sharp_angle_deg: None,
            bevel_borrow_deg: None,
            split_seams: false,
        }
    }

    pub fn validate(&self) -> Result<(), KernelError> {
        if self.split_seams && matches!(self.mode, NormalPolicyMode::Flat) {
            return Err(KernelError::invalid_value(
                "normals.splitSeams",
                "splitSeams cannot be combined with flat shading",
            ));
        }
        if let Some(deg) = self.sharp_angle_deg {
            if !deg.is_finite() || !(0.0..=180.0).contains(&deg) {
                return Err(KernelError::invalid_value(
                    "normals.sharpAngleDeg",
                    "must be finite and within [0, 180]",
                ));
            }
        }
        if let Some(deg) = self.bevel_borrow_deg {
            if !deg.is_finite() || !(0.0..=180.0).contains(&deg) {
                return Err(KernelError::invalid_value(
                    "normals.bevelBorrowDeg",
                    "must be finite and within [0, 180]",
                ));
            }
            if !matches!(self.mode, NormalPolicyMode::Weighted) {
                return Err(KernelError::invalid_value(
                    "normals.bevelBorrowDeg",
                    "bevelBorrowDeg is valid only with weighted shading",
                ));
            }
        }
        if let NormalPolicyMode::AutoSmooth { angle_deg } = self.mode {
            if !angle_deg.is_finite() || !(0.0..=180.0).contains(&angle_deg) {
                return Err(KernelError::invalid_value(
                    "normals.angleDeg",
                    "must be finite and within [0, 180]",
                ));
            }
        }
        Ok(())
    }

    pub fn to_normal_mode(&self) -> Result<NormalMode, KernelError> {
        self.validate()?;
        let split = self.split_seams.then_some(NormalSplit::Seams);
        let shading = match self.mode {
            NormalPolicyMode::Flat => NormalShading::Flat,
            NormalPolicyMode::Smooth => NormalShading::Smooth,
            NormalPolicyMode::Weighted => NormalShading::Weighted {
                bevel_borrow: self.bevel_borrow_deg,
                face_weight: BTreeMap::new(),
            },
            NormalPolicyMode::AutoSmooth { angle_deg } => {
                NormalShading::AutoSmooth { angle: angle_deg }
            }
        };
        Ok(NormalMode {
            shading,
            split,
            sharp_angle_deg: if matches!(self.mode, NormalPolicyMode::AutoSmooth { .. }) {
                None
            } else {
                self.sharp_angle_deg
            },
        })
    }

    /// Canonical bit-exact grouping key for deduplicating exporter calls.
    fn key(&self) -> (u8, u64, Option<u64>, Option<u64>, bool) {
        let (tag, angle_bits) = match self.mode {
            NormalPolicyMode::Flat => (0, 0),
            NormalPolicyMode::Smooth => (1, 0),
            NormalPolicyMode::Weighted => (2, 0),
            NormalPolicyMode::AutoSmooth { angle_deg } => (3, (angle_deg + 0.0).to_bits()),
        };
        (
            tag,
            angle_bits,
            self.sharp_angle_deg.map(|v| (v + 0.0).to_bits()),
            self.bevel_borrow_deg.map(|v| (v + 0.0).to_bits()),
            self.split_seams,
        )
    }
}

/// Immutable per-edge intent override (sharp, finite/infinite crease, UV seam).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct EdgePolicyOverride {
    pub sharp: Option<bool>,
    /// `0.0` clears sharpness, `[0.25, 9.75]` sets a finite crease, `>= 10.0` / `INFINITY` sets infinite sharp.
    pub crease: Option<f64>,
    pub seam: Option<bool>,
}

impl EdgePolicyOverride {
    pub fn validate(&self) -> Result<(), KernelError> {
        if self.sharp.is_none() && self.crease.is_none() && self.seam.is_none() {
            return Err(KernelError::invalid_value(
                "policy.edge",
                "edge policy must specify at least one of sharp, crease, or seam",
            ));
        }
        if let Some(c) = self.crease {
            if c.is_nan() || c < 0.0 {
                return Err(KernelError::invalid_value(
                    "policy.edge.crease",
                    "crease sharpness must be >= 0 or Infinity (not NaN)",
                ));
            }
        }
        if let (Some(sharp), Some(crease)) = (self.sharp, self.crease) {
            let compatible = (sharp && crease >= crate::mesh::rewrite::CREASE_INFINITE)
                || (!sharp && crease == 0.0);
            if !compatible {
                return Err(KernelError::invalid_value(
                    "policy.edge",
                    "sharp and crease specify conflicting sharpness levels",
                ));
            }
        }
        Ok(())
    }
}

/// Immutable selection-scoped override applied cleanly without duplicating geometry.
#[derive(Debug, Clone, PartialEq)]
pub struct SelectionPolicyOverride {
    pub id: String,
    pub selector: SelectorNode,
    pub cardinality: Cardinality,
    pub material: Option<String>,
    pub edge: Option<EdgePolicyOverride>,
    pub normals: Option<NormalPolicy>,
}

impl SelectionPolicyOverride {
    pub fn validate(&self) -> Result<Domain, KernelError> {
        if self.id.trim().is_empty() || self.id.chars().any(|c| (c as u32) < 0x20) {
            return Err(KernelError::invalid_value(
                "policy.id",
                "policy id must be non-empty and contain no control characters",
            ));
        }
        let domain = validate_node(&self.selector)?;
        if let Cardinality::Range { min, max } = self.cardinality {
            if min > max {
                return Err(KernelError::invalid_value(
                    "policy.cardinality",
                    format!("range min ({min}) must be <= max ({max})"),
                ));
            }
        }
        if self.material.is_none() && self.edge.is_none() && self.normals.is_none() {
            return Err(KernelError::invalid_value(
                "policy",
                "policy override must specify material, edge, or normals",
            ));
        }
        if let Some(ref mat) = self.material {
            if mat.trim().is_empty() || mat.chars().any(|c| (c as u32) < 0x20) {
                return Err(KernelError::invalid_value(
                    "policy.material",
                    "material slot must be non-empty and contain no control characters",
                ));
            }
            if domain != Domain::Face {
                return Err(KernelError::invalid_value(
                    "policy.material",
                    format!("material override requires Face selector, got {domain:?}"),
                ));
            }
        }
        if let Some(ref normals) = self.normals {
            normals.validate()?;
            if domain != Domain::Face {
                return Err(KernelError::invalid_value(
                    "policy.normals",
                    format!("normal policy override requires Face selector, got {domain:?}"),
                ));
            }
        }
        if let Some(ref edge) = self.edge {
            edge.validate()?;
            if domain != Domain::Edge {
                return Err(KernelError::invalid_value(
                    "policy.edge",
                    format!("edge policy override requires Edge selector, got {domain:?}"),
                ));
            }
        }
        Ok(domain)
    }
}

/// Input specification for one named part in `JoinedAssembly::from_parts`.
pub struct PartSpec<'a> {
    pub name: &'a str,
    pub mesh: &'a EditMesh,
    pub translate: Vec3,
    pub attribution: Attribution,
    pub normal_policy: Option<NormalPolicy>,
}

/// Stable metadata describing one logical part's contiguous ranges inside a joined `EditMesh`.
#[derive(Debug, Clone, PartialEq)]
pub struct PartMetadata {
    pub id: u64,
    pub name: String,
    pub tag_name: String,
    pub face_range: Range<usize>,
    pub vertex_range: Range<usize>,
    pub face_count: usize,
    pub vertex_count: usize,
    pub normal_policy: Option<NormalPolicy>,
}

/// Index-buffer slice belonging to one part within one merged material submesh.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartMaterialRange {
    pub material_slot: u32,
    pub material_name: String,
    pub index_offset: u32,
    pub index_count: u32,
}

/// Explainable export range summary for one logical assembly part.
#[derive(Debug, Clone, PartialEq)]
pub struct PartExportRange {
    pub part_id: u64,
    pub name: String,
    pub normal_policy: Option<NormalPolicy>,
    pub ranges: Vec<PartMaterialRange>,
}

/// Output of `JoinedAssembly::export_to_built` using the single authoritative exporter.
pub struct AssemblyExportResult {
    pub built: BuiltMesh,
    pub part_ranges: Vec<PartExportRange>,
    pub used_single_exporter_fast_path: bool,
}

/// Immutable assembly holding ONE shared `Arc<EditMesh>` plus logical part metadata and
/// selection-scoped policy overrides (zero geometry copies on rename or policy updates).
#[derive(Clone)]
pub struct JoinedAssembly {
    pub mesh: Arc<EditMesh>,
    pub parts: Vec<PartMetadata>,
    pub policies: Vec<SelectionPolicyOverride>,
    next_part_id: u64,
}

fn alloc_unique_part_tag(mesh: &mut EditMesh, next_id: &mut u64) -> (u64, String, i32) {
    loop {
        let id = *next_id;
        *next_id = next_id.wrapping_add(1).max(1);
        let candidate = part_tag_name(&id.to_string());
        if mesh.find_tag_index(&candidate) < 0 {
            let ti = mesh.tag_index(&candidate, true);
            return (id, candidate, ti);
        }
    }
}

fn rewrite_part_name_in_node(node: &SelectorNode, old: &str, new: &str) -> SelectorNode {
    match node {
        SelectorNode::Part(name) if name == old => SelectorNode::Part(new.to_string()),
        SelectorNode::Not { domain, src } => SelectorNode::Not {
            domain: *domain,
            src: Box::new(rewrite_part_name_in_node(src, old, new)),
        },
        SelectorNode::Largest(src) => {
            SelectorNode::Largest(Box::new(rewrite_part_name_in_node(src, old, new)))
        }
        SelectorNode::Smallest(src) => {
            SelectorNode::Smallest(Box::new(rewrite_part_name_in_node(src, old, new)))
        }
        SelectorNode::Grow { steps, src } => SelectorNode::Grow {
            steps: *steps,
            src: Box::new(rewrite_part_name_in_node(src, old, new)),
        },
        SelectorNode::Shrink { steps, src } => SelectorNode::Shrink {
            steps: *steps,
            src: Box::new(rewrite_part_name_in_node(src, old, new)),
        },
        SelectorNode::Connected { smooth, src } => SelectorNode::Connected {
            smooth: *smooth,
            src: Box::new(rewrite_part_name_in_node(src, old, new)),
        },
        SelectorNode::ToEdges { include, src } => SelectorNode::ToEdges {
            include: *include,
            src: Box::new(rewrite_part_name_in_node(src, old, new)),
        },
        SelectorNode::Boundary(src) => {
            SelectorNode::Boundary(Box::new(rewrite_part_name_in_node(src, old, new)))
        }
        SelectorNode::ToVerts { include, src } => SelectorNode::ToVerts {
            include: *include,
            src: Box::new(rewrite_part_name_in_node(src, old, new)),
        },
        SelectorNode::ToFaces(src) => {
            SelectorNode::ToFaces(Box::new(rewrite_part_name_in_node(src, old, new)))
        }
        SelectorNode::Loop(src) => {
            SelectorNode::Loop(Box::new(rewrite_part_name_in_node(src, old, new)))
        }
        SelectorNode::Ring(src) => {
            SelectorNode::Ring(Box::new(rewrite_part_name_in_node(src, old, new)))
        }
        SelectorNode::And { domain, a, b } => SelectorNode::And {
            domain: *domain,
            a: Box::new(rewrite_part_name_in_node(a, old, new)),
            b: Box::new(rewrite_part_name_in_node(b, old, new)),
        },
        SelectorNode::Or { domain, a, b } => SelectorNode::Or {
            domain: *domain,
            a: Box::new(rewrite_part_name_in_node(a, old, new)),
            b: Box::new(rewrite_part_name_in_node(b, old, new)),
        },
        SelectorNode::Minus { domain, a, b } => SelectorNode::Minus {
            domain: *domain,
            a: Box::new(rewrite_part_name_in_node(a, old, new)),
            b: Box::new(rewrite_part_name_in_node(b, old, new)),
        },
        other => other.clone(),
    }
}

fn rewrite_part_tags_in_node(node: &SelectorNode, map: &BTreeMap<String, String>) -> SelectorNode {
    match node {
        SelectorNode::Tag(t) => SelectorNode::Tag(map.get(t).cloned().unwrap_or_else(|| t.clone())),
        SelectorNode::Part(name) => {
            if let Some(tag) = map.get(name) {
                SelectorNode::Tag(tag.clone())
            } else {
                node.clone()
            }
        }
        SelectorNode::Not { domain, src } => SelectorNode::Not {
            domain: *domain,
            src: Box::new(rewrite_part_tags_in_node(src, map)),
        },
        SelectorNode::Largest(src) => {
            SelectorNode::Largest(Box::new(rewrite_part_tags_in_node(src, map)))
        }
        SelectorNode::Smallest(src) => {
            SelectorNode::Smallest(Box::new(rewrite_part_tags_in_node(src, map)))
        }
        SelectorNode::Grow { steps, src } => SelectorNode::Grow {
            steps: *steps,
            src: Box::new(rewrite_part_tags_in_node(src, map)),
        },
        SelectorNode::Shrink { steps, src } => SelectorNode::Shrink {
            steps: *steps,
            src: Box::new(rewrite_part_tags_in_node(src, map)),
        },
        SelectorNode::Connected { smooth, src } => SelectorNode::Connected {
            smooth: *smooth,
            src: Box::new(rewrite_part_tags_in_node(src, map)),
        },
        SelectorNode::ToEdges { include, src } => SelectorNode::ToEdges {
            include: *include,
            src: Box::new(rewrite_part_tags_in_node(src, map)),
        },
        SelectorNode::Boundary(src) => {
            SelectorNode::Boundary(Box::new(rewrite_part_tags_in_node(src, map)))
        }
        SelectorNode::ToVerts { include, src } => SelectorNode::ToVerts {
            include: *include,
            src: Box::new(rewrite_part_tags_in_node(src, map)),
        },
        SelectorNode::ToFaces(src) => {
            SelectorNode::ToFaces(Box::new(rewrite_part_tags_in_node(src, map)))
        }
        SelectorNode::Loop(src) => {
            SelectorNode::Loop(Box::new(rewrite_part_tags_in_node(src, map)))
        }
        SelectorNode::Ring(src) => {
            SelectorNode::Ring(Box::new(rewrite_part_tags_in_node(src, map)))
        }
        SelectorNode::And { domain, a, b } => SelectorNode::And {
            domain: *domain,
            a: Box::new(rewrite_part_tags_in_node(a, map)),
            b: Box::new(rewrite_part_tags_in_node(b, map)),
        },
        SelectorNode::Or { domain, a, b } => SelectorNode::Or {
            domain: *domain,
            a: Box::new(rewrite_part_tags_in_node(a, map)),
            b: Box::new(rewrite_part_tags_in_node(b, map)),
        },
        SelectorNode::Minus { domain, a, b } => SelectorNode::Minus {
            domain: *domain,
            a: Box::new(rewrite_part_tags_in_node(a, map)),
            b: Box::new(rewrite_part_tags_in_node(b, map)),
        },
        other => other.clone(),
    }
}

fn scope_node_to_tags(
    node: SelectorNode,
    domain: Domain,
    part_tags: &[String],
) -> SelectorNode {
    let mut iter = part_tags.iter().map(|t| SelectorNode::Tag(t.clone()));
    let Some(first) = iter.next() else {
        return node;
    };
    let face_scope = iter.fold(first, |a, b| SelectorNode::Or {
        domain: Domain::Face,
        a: Box::new(a),
        b: Box::new(b),
    });
    let scope = match domain {
        Domain::Face => face_scope,
        Domain::Edge => SelectorNode::ToEdges {
            include: Inclusion::Touching,
            src: Box::new(face_scope),
        },
        Domain::Vert => SelectorNode::ToVerts {
            include: Inclusion::Touching,
            src: Box::new(face_scope),
        },
    };
    SelectorNode::And {
        domain,
        a: Box::new(scope),
        b: Box::new(node),
    }
}

fn extract_face_subset_mesh(source: &EditMesh, faces: &[i32]) -> Result<EditMesh, KernelError> {
    let mut dst = EditMesh::new();
    let mut v_map: Vec<i32> = vec![NONE; source.vertex_high_water as usize];
    let tag_map: Vec<i32> = source
        .tag_names
        .iter()
        .map(|name| dst.tag_index(name, true))
        .collect();
    let mut mat_map: Vec<i32> = vec![NONE; source.material_names.len()];
    let mut label_map: Vec<i32> = vec![NONE; source.label_names.len()];
    let mut role_map: Vec<i32> = vec![NONE; source.role_names.len()];
    let active_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
        .into_iter()
        .filter(|&k| source.channels[k as usize].is_some())
        .collect();

    let mut mapped_loop: Vec<i32> = Vec::with_capacity(8);
    let mut from_halves: Vec<i32> = Vec::with_capacity(8);
    for &f in faces {
        if !source.is_face_alive(f) {
            continue;
        }
        mapped_loop.clear();
        from_halves.clear();
        let start = source.f_half[f as usize];
        let mut h = start;
        loop {
            from_halves.push(h);
            let sv = source.h_vert[h as usize] as usize;
            let mut dv = v_map[sv];
            if dv == NONE {
                let p = source.position(sv as i32);
                dv = dst.add_vertex(p[0], p[1], p[2])?;
                v_map[sv] = dv;
            }
            mapped_loop.push(dv);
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
        let li = source.f_label[f as usize] as usize;
        let ri = source.f_role[f as usize] as usize;
        if li != 0 {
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
        }
        if ri != 0 {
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
        if !active_channels.is_empty() {
            let mut th = dst.f_half[g as usize];
            for &fh in &from_halves {
                for &kind in &active_channels {
                    if let Some(val) = source.corner(kind, fh) {
                        dst.set_corner(kind, th, val);
                    }
                }
                th = dst.h_next[th as usize];
            }
        }
    }
    dst.patch_count = source.domain_patch_count();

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
    Ok(dst)
}

fn export_single_policy_mesh(
    mesh: &EditMesh,
    policy: &NormalPolicy,
    output_mode: OutputMode,
    missing_uv: MissingUvPolicy,
) -> Result<(ExportMeshOutput, Vec<CornerChannelKind>), KernelError> {
    let normals = policy.to_normal_mode()?;
    let interleaved = matches!(
        output_mode,
        OutputMode::Interleaved | OutputMode::InterleavedWithChannels
    );
    let opts = ExportMeshOptions {
        normals,
        interleaved,
        ..Default::default()
    };
    let faces = mesh.faces();
    let (unwrapped_owned, _uv_diag) =
        crate::query::export_mesh::maybe_auto_unwrap_missing_uv0(mesh, &faces, missing_uv)
            .map_err(|e| e.into_kernel_error())?;
    let src = unwrapped_owned.as_ref().unwrap_or(mesh);
    let out = export_mesh(src, &opts).map_err(|e| e.into_kernel_error())?;
    let mut exported = Vec::new();
    for k in 0..8 {
        if out.uvs[k].is_some() {
            exported.push(CornerChannelKind::from_id(k as u8).expect("uv channel id"));
        }
    }
    if out.color.is_some() {
        exported.push(CornerChannelKind::Color);
    }
    Ok((out, exported))
}

fn layout_from_exported(exported: &[CornerChannelKind]) -> Result<VertexLayoutSpec, KernelError> {
    let mut entries = vec![
        (AttributeKind::Position, AttributeFormat::Float32x3),
        (AttributeKind::Normal, AttributeFormat::Float32x3),
        (AttributeKind::Tangent, AttributeFormat::Float32x4),
    ];
    for &kind in exported {
        let ak = match kind {
            CornerChannelKind::Uv0 => AttributeKind::Uv,
            CornerChannelKind::Uv1 => AttributeKind::Uv1,
            CornerChannelKind::Uv2 => AttributeKind::Uv2,
            CornerChannelKind::Uv3 => AttributeKind::Uv3,
            CornerChannelKind::Uv4 => AttributeKind::Uv4,
            CornerChannelKind::Uv5 => AttributeKind::Uv5,
            CornerChannelKind::Uv6 => AttributeKind::Uv6,
            CornerChannelKind::Uv7 => AttributeKind::Uv7,
            CornerChannelKind::Color => AttributeKind::Color,
            CornerChannelKind::Domain => continue,
        };
        entries.push((ak, ak.default_format()));
    }
    VertexLayoutSpec::from_entries(&entries, true)
}

fn push_f32_bytes(out: &mut Vec<u8>, values: &[f32]) {
    out.reserve(values.len() * 4);
    for &v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
}

fn pack_channels(
    exported: &[CornerChannelKind],
    positions: &[f32],
    normals: &[f32],
    tangents: &[f32],
    uvs: &[Option<Vec<f32>>; 8],
    color: &Option<Vec<f32>>,
) -> Vec<ChannelBuffer> {
    let mut channels = Vec::with_capacity(3 + exported.len());
    for (kind, data) in [
        (AttributeKind::Position, positions),
        (AttributeKind::Normal, normals),
        (AttributeKind::Tangent, tangents),
    ] {
        let mut bytes = Vec::with_capacity(data.len() * 4);
        push_f32_bytes(&mut bytes, data);
        channels.push(ChannelBuffer {
            kind,
            format: kind.default_format(),
            bytes,
        });
    }
    for &kind in exported {
        let (ak, data) = match kind {
            CornerChannelKind::Color => (AttributeKind::Color, color.as_deref().expect("color")),
            _ => (
                match kind {
                    CornerChannelKind::Uv0 => AttributeKind::Uv,
                    CornerChannelKind::Uv1 => AttributeKind::Uv1,
                    CornerChannelKind::Uv2 => AttributeKind::Uv2,
                    CornerChannelKind::Uv3 => AttributeKind::Uv3,
                    CornerChannelKind::Uv4 => AttributeKind::Uv4,
                    CornerChannelKind::Uv5 => AttributeKind::Uv5,
                    CornerChannelKind::Uv6 => AttributeKind::Uv6,
                    CornerChannelKind::Uv7 => AttributeKind::Uv7,
                    _ => unreachable!(),
                },
                uvs[kind as usize].as_deref().expect("uv channel"),
            ),
        };
        let mut bytes = Vec::with_capacity(data.len() * 4);
        push_f32_bytes(&mut bytes, data);
        channels.push(ChannelBuffer {
            kind: ak,
            format: ak.default_format(),
            bytes,
        });
    }
    channels.sort_by_key(|c| c.kind as u8);
    channels
}

impl JoinedAssembly {
    /// Join independent parts into one shared `EditMesh` with immutable part tags and ranges.
    /// Zero welding, zero boolean, zero duplicate geometry copies.
    pub fn from_parts(specs: &[PartSpec<'_>]) -> Result<Self, KernelError> {
        if specs.is_empty() {
            return Err(KernelError::invalid_value(
                "parts",
                "at least one part is required",
            ));
        }
        let mut mesh = EditMesh::new();
        let mut parts = Vec::with_capacity(specs.len());
        let mut seen_names = HashSet::with_capacity(specs.len());
        let mut next_part_id = 1u64;

        for spec in specs {
            validate_part_name(spec.name)?;
            if !seen_names.insert(spec.name.to_string()) {
                return Err(KernelError::precondition(
                    "parts",
                    format!("duplicate part name '{}'", spec.name),
                ));
            }
            if let Some(ref np) = spec.normal_policy {
                np.validate()?;
            }
            let (id, tag_name, tag_idx) = alloc_unique_part_tag(&mut mesh, &mut next_part_id);
            let f_start = mesh.face_high_water as usize;
            let v_start = mesh.vertex_high_water as usize;
            let mut attr = spec.attribution;
            if attr.tag < 0 {
                attr.tag = tag_idx;
            }
            let face_count = append_mesh(&mut mesh, spec.mesh, spec.translate, attr)?;
            let f_end = mesh.face_high_water as usize;
            let v_end = mesh.vertex_high_water as usize;
            if attr.tag != tag_idx {
                for f in f_start..f_end {
                    if mesh.is_face_alive(f as i32) {
                        mesh.add_tag(f as i32, tag_idx);
                    }
                }
            }
            parts.push(PartMetadata {
                id,
                name: spec.name.to_string(),
                tag_name,
                face_range: f_start..f_end,
                vertex_range: v_start..v_end,
                face_count,
                vertex_count: spec.mesh.vertex_count(),
                normal_policy: spec.normal_policy.clone(),
            });
        }

        Ok(Self {
            mesh: Arc::new(mesh),
            parts,
            policies: Vec::new(),
            next_part_id,
        })
    }

    /// Join multiple `JoinedAssembly` instances, preserving per-part identity and scoping
    /// every child policy strictly to its originating child's part tags.
    pub fn join(children: &[&JoinedAssembly]) -> Result<Self, KernelError> {
        if children.is_empty() {
            return Err(KernelError::invalid_value(
                "parts",
                "at least one assembly is required",
            ));
        }
        let mut mesh = EditMesh::new();
        let mut parts = Vec::new();
        let mut policies = Vec::new();
        let mut seen_names = HashSet::new();
        let mut next_part_id = 1u64;

        for child in children {
            let mut child_tag_remap: BTreeMap<String, String> = BTreeMap::new();
            let mut child_new_tags: Vec<String> = Vec::with_capacity(child.parts.len());

            for part in &child.parts {
                validate_part_name(&part.name)?;
                if !seen_names.insert(part.name.clone()) {
                    return Err(KernelError::precondition(
                        "parts",
                        format!("duplicate part name '{}'", part.name),
                    ));
                }
                let src_faces: Vec<i32> = part
                    .face_range
                    .clone()
                    .map(|f| f as i32)
                    .filter(|&f| child.mesh.is_face_alive(f))
                    .collect();
                let part_slice = extract_face_subset_mesh(&child.mesh, &src_faces)?;
                let (id, new_tag, new_tag_idx) = alloc_unique_part_tag(&mut mesh, &mut next_part_id);
                let f_start = mesh.face_high_water as usize;
                let v_start = mesh.vertex_high_water as usize;
                let face_count =
                    append_mesh(&mut mesh, &part_slice, [0.0; 3], Attribution::default())?;
                let f_end = mesh.face_high_water as usize;
                let v_end = mesh.vertex_high_water as usize;
                // Remove old internal child part tag bit on copied faces if it differs, and apply new_tag.
                let old_ti = mesh.find_tag_index(&part.tag_name);
                for f in f_start..f_end {
                    if mesh.is_face_alive(f as i32) {
                        if old_ti >= 0 && old_ti != new_tag_idx {
                            let word = (old_ti as usize) >> 5;
                            let mask = !(1u32 << ((old_ti as usize) & 31));
                            mesh.f_tags[f * mesh.tag_words + word] &= mask;
                        }
                        mesh.add_tag(f as i32, new_tag_idx);
                    }
                }
                child_tag_remap.insert(part.tag_name.clone(), new_tag.clone());
                child_tag_remap.insert(part.name.clone(), new_tag.clone());
                child_new_tags.push(new_tag.clone());
                parts.push(PartMetadata {
                    id,
                    name: part.name.clone(),
                    tag_name: new_tag,
                    face_range: f_start..f_end,
                    vertex_range: v_start..v_end,
                    face_count,
                    vertex_count: part_slice.vertex_count(),
                    normal_policy: part.normal_policy.clone(),
                });
            }

            for policy in &child.policies {
                let domain = validate_node(&policy.selector)?;
                let remapped = rewrite_part_tags_in_node(&policy.selector, &child_tag_remap);
                let scoped = scope_node_to_tags(remapped, domain, &child_new_tags);
                policies.push(SelectionPolicyOverride {
                    id: policy.id.clone(),
                    selector: scoped,
                    cardinality: policy.cardinality,
                    material: policy.material.clone(),
                    edge: policy.edge,
                    normals: policy.normals.clone(),
                });
            }
        }

        Ok(Self {
            mesh: Arc::new(mesh),
            parts,
            policies,
            next_part_id,
        })
    }

    /// Logical `part_name -> immutable tag_name` alias map for `SelectorNode::Part`.
    pub fn part_aliases(&self) -> PartAliases {
        self.parts
            .iter()
            .map(|p| (p.name.clone(), p.tag_name.clone()))
            .collect()
    }

    /// Evaluate a declarative selector against this assembly using logical part aliases.
    pub fn select(
        &self,
        node: &SelectorNode,
        cardinality: Cardinality,
    ) -> Result<Vec<i32>, KernelError> {
        let aliases = self.part_aliases();
        resolve_selector_with_context(&self.mesh, node, cardinality, Some(&aliases))
    }

    /// Rename a logical part without copying or mutating any geometry buffers.
    pub fn rename_part(&self, old_name: &str, new_name: &str) -> Result<Self, KernelError> {
        validate_part_name(new_name)?;
        if !self.parts.iter().any(|p| p.name == old_name) {
            let names: Vec<&str> = self.parts.iter().map(|p| p.name.as_str()).collect();
            return Err(KernelError::selection_empty(
                "part",
                format!("part '{old_name}' not found (available parts={names:?})"),
            ));
        }
        if old_name != new_name && self.parts.iter().any(|p| p.name == new_name) {
            return Err(KernelError::precondition(
                "part",
                format!("part name '{new_name}' already exists"),
            ));
        }
        let mut parts = self.parts.clone();
        for p in &mut parts {
            if p.name == old_name {
                p.name = new_name.to_string();
            }
        }
        let policies = self
            .policies
            .iter()
            .map(|pol| SelectionPolicyOverride {
                id: pol.id.clone(),
                selector: rewrite_part_name_in_node(&pol.selector, old_name, new_name),
                cardinality: pol.cardinality,
                material: pol.material.clone(),
                edge: pol.edge,
                normals: pol.normals.clone(),
            })
            .collect();
        Ok(Self {
            mesh: Arc::clone(&self.mesh),
            parts,
            policies,
            next_part_id: self.next_part_id,
        })
    }

    /// Return a new assembly sharing the exact same `Arc<EditMesh>` with an updated part normal policy.
    pub fn with_part_normal_policy(
        &self,
        part_name: &str,
        policy: NormalPolicy,
    ) -> Result<Self, KernelError> {
        policy.validate()?;
        if !self.parts.iter().any(|p| p.name == part_name) {
            let names: Vec<&str> = self.parts.iter().map(|p| p.name.as_str()).collect();
            return Err(KernelError::selection_empty(
                "part",
                format!("part '{part_name}' not found (available parts={names:?})"),
            ));
        }
        let mut parts = self.parts.clone();
        for p in &mut parts {
            if p.name == part_name {
                p.normal_policy = Some(policy.clone());
            }
        }
        Ok(Self {
            mesh: Arc::clone(&self.mesh),
            parts,
            policies: self.policies.clone(),
            next_part_id: self.next_part_id,
        })
    }

    /// Append an immutable selection-scoped policy override after validating selector & cardinality.
    /// Shares the exact same `Arc<EditMesh>` (zero geometry copies).
    pub fn with_policy(&self, policy: SelectionPolicyOverride) -> Result<Self, KernelError> {
        policy.validate()?;
        let aliases = self.part_aliases();
        let _ = resolve_selector_with_context(
            &self.mesh,
            &policy.selector,
            policy.cardinality,
            Some(&aliases),
        )?;
        let mut policies = self.policies.clone();
        policies.push(policy);
        Ok(Self {
            mesh: Arc::clone(&self.mesh),
            parts: self.parts.clone(),
            policies,
            next_part_id: self.next_part_id,
        })
    }

    /// Materialize material and edge-intent policy overrides onto one working `EditMesh` clone.
    pub fn materialize(&self) -> Result<EditMesh, KernelError> {
        let mut work = (*self.mesh).clone();
        self.apply_material_and_edge_policies(&mut work)?;
        Ok(work)
    }

    fn apply_material_and_edge_policies(&self, work: &mut EditMesh) -> Result<(), KernelError> {
        let aliases = self.part_aliases();
        for policy in &self.policies {
            if policy.material.is_none() && policy.edge.is_none() {
                continue;
            }
            let ids = resolve_selector_with_context(
                work,
                &policy.selector,
                policy.cardinality,
                Some(&aliases),
            )?;
            if let Some(ref slot) = policy.material {
                let mi = work.name_index_material(slot);
                for &f in &ids {
                    work.f_material[f as usize] = mi;
                }
            }
            if let Some(edge_pol) = policy.edge {
                for &e in &ids {
                    let eu = e as usize;
                    if let Some(crease) = edge_pol.crease {
                        work.e_flags[eu] = with_crease(work.e_flags[eu], crease);
                    } else if let Some(sharp) = edge_pol.sharp {
                        work.e_flags[eu] = set_edge_intent_flag(work.e_flags[eu], EDGE_SHARP, sharp);
                    }
                    if let Some(seam) = edge_pol.seam {
                        work.e_flags[eu] = set_edge_intent_flag(work.e_flags[eu], EDGE_SEAM, seam);
                    }
                }
            }
        }
        Ok(())
    }

    /// Export this assembly through the single authoritative exporter (`query::export_mesh`),
    /// honoring per-part and per-selection `NormalPolicy` overrides without shadow copies.
    pub fn export_to_built(
        &self,
        default_normals: &NormalPolicy,
        output_mode: OutputMode,
        missing_uv: MissingUvPolicy,
    ) -> Result<AssemblyExportResult, KernelError> {
        default_normals.validate()?;
        let has_mesh_overrides = self
            .policies
            .iter()
            .any(|p| p.material.is_some() || p.edge.is_some());
        let owned_work = if has_mesh_overrides {
            Some(self.materialize()?)
        } else {
            None
        };
        let work_mesh: &EditMesh = owned_work.as_ref().unwrap_or(&self.mesh);
        let aliases = self.part_aliases();

        // Determine each face's owning part and effective normal policy in assembly order.
        let mut face_owner: HashMap<i32, usize> = HashMap::new();
        let mut face_policy: HashMap<i32, NormalPolicy> = HashMap::new();
        for (p_idx, part) in self.parts.iter().enumerate() {
            let base = part
                .normal_policy
                .as_ref()
                .unwrap_or(default_normals)
                .clone();
            for f in part.face_range.clone() {
                let fi = f as i32;
                if work_mesh.is_face_alive(fi) {
                    face_owner.insert(fi, p_idx);
                    face_policy.insert(fi, base.clone());
                }
            }
        }
        for policy in &self.policies {
            let Some(ref np) = policy.normals else {
                continue;
            };
            let ids = resolve_selector_with_context(
                work_mesh,
                &policy.selector,
                policy.cardinality,
                Some(&aliases),
            )?;
            for fi in ids {
                face_policy.insert(fi, np.clone());
            }
        }

        // Preserve first-seen part order for deterministic range ordering.
        let mut group_order: Vec<(u8, u64, Option<u64>, Option<u64>, bool)> = Vec::new();
        let mut group_policies: HashMap<(u8, u64, Option<u64>, Option<u64>, bool), NormalPolicy> =
            HashMap::new();
        let mut group_faces: HashMap<(u8, u64, Option<u64>, Option<u64>, bool), Vec<i32>> =
            HashMap::new();
        for part in &self.parts {
            for f in part.face_range.clone() {
                let fi = f as i32;
                if !work_mesh.is_face_alive(fi) {
                    continue;
                }
                let np = face_policy
                    .get(&fi)
                    .unwrap_or(default_normals)
                    .clone();
                let k = np.key();
                if !group_policies.contains_key(&k) {
                    group_order.push(k);
                    group_policies.insert(k, np);
                }
                group_faces.entry(k).or_default().push(fi);
            }
        }

        let used_single_exporter_fast_path = group_order.len() == 1;
        let mut merged_slots: Vec<String> = Vec::new();
        let mut slot_lookup: HashMap<String, u32> = HashMap::new();
        let mut positions: Vec<f32> = Vec::new();
        let mut normals: Vec<f32> = Vec::new();
        let mut tangents: Vec<f32> = Vec::new();
        let mut uvs: [Option<Vec<f32>>; 8] = Default::default();
        let mut color: Option<Vec<f32>> = None;
        let mut interleaved: Vec<u8> = Vec::new();
        let mut layout: Option<VertexLayoutSpec> = None;
        let mut exported_channels: Vec<CornerChannelKind> = Vec::new();
        let mut aabb = [
            f32::INFINITY,
            f32::INFINITY,
            f32::INFINITY,
            f32::NEG_INFINITY,
            f32::NEG_INFINITY,
            f32::NEG_INFINITY,
        ];
        // Collect triangles as (part_idx, merged_slot, [v0, v1, v2]) so submeshes group by material
        // slot while preserving deterministic part order inside each slot.
        let mut all_tris: Vec<(usize, u32, [u32; 3])> = Vec::new();
        let mut diagnostics: Vec<String> = Vec::new();
        let mut base_vertex = 0u32;
        let mut all_u16 = true;

        for key in &group_order {
            let pol = &group_policies[key];
            let faces = &group_faces[key];
            let (out, exported, face_to_part): (ExportMeshOutput, Vec<CornerChannelKind>, Vec<usize>) =
                if used_single_exporter_fast_path {
                    let (o, e) = export_single_policy_mesh(work_mesh, pol, output_mode, missing_uv)?;
                    let map = o
                        .sidecar
                        .triangle_face
                        .iter()
                        .map(|&f| face_owner.get(&f).copied().unwrap_or(0))
                        .collect();
                    (o, e, map)
                } else {
                    let sub_mesh = extract_face_subset_mesh(work_mesh, faces)?;
                    let sub_part: Vec<usize> = faces
                        .iter()
                        .map(|&f| face_owner.get(&f).copied().unwrap_or(0))
                        .collect();
                    let (o, e) = export_single_policy_mesh(&sub_mesh, pol, output_mode, missing_uv)?;
                    let map = o
                        .sidecar
                        .triangle_face
                        .iter()
                        .map(|&sf| sub_part.get(sf as usize).copied().unwrap_or(0))
                        .collect();
                    (o, e, map)
                };

            let this_layout = layout_from_exported(&exported)?;
            if let Some(ref expected) = layout {
                if expected != &this_layout {
                    return Err(KernelError::precondition(
                        "export.layout",
                        format!(
                            "assembly parts produced mismatched vertex layouts (expected stride {}, got {})",
                            expected.array_stride, this_layout.array_stride
                        ),
                    ));
                }
            } else {
                layout = Some(this_layout);
                exported_channels = exported.clone();
            }

            if !out.use_u16 {
                all_u16 = false;
            }
            for k in 0..3 {
                aabb[k] = aabb[k].min(out.aabb[k]);
                aabb[3 + k] = aabb[3 + k].max(out.aabb[3 + k]);
            }
            diagnostics.extend(out.diagnostics.into_iter().map(|d| d.to_json()));

            let local_to_merged: Vec<u32> = out
                .material_slots
                .iter()
                .map(|name| {
                    if let Some(&idx) = slot_lookup.get(name) {
                        idx
                    } else {
                        let idx = merged_slots.len() as u32;
                        slot_lookup.insert(name.clone(), idx);
                        merged_slots.push(name.clone());
                        idx
                    }
                })
                .collect();

            if matches!(
                output_mode,
                OutputMode::Interleaved | OutputMode::InterleavedWithChannels
            ) {
                interleaved.extend_from_slice(&out.interleaved);
            }
            if matches!(
                output_mode,
                OutputMode::Separate | OutputMode::InterleavedWithChannels
            ) {
                positions.extend_from_slice(&out.positions);
                normals.extend_from_slice(&out.normals);
                tangents.extend_from_slice(&out.tangents);
                for &ch in &exported {
                    match ch {
                        CornerChannelKind::Color => {
                            color
                                .get_or_insert_with(Vec::new)
                                .extend_from_slice(out.color.as_deref().expect("color"));
                        }
                        _ => {
                            let idx = ch as usize;
                            uvs[idx]
                                .get_or_insert_with(Vec::new)
                                .extend_from_slice(out.uvs[idx].as_deref().expect("uv"));
                        }
                    }
                }
            }

            for sm in &out.submeshes {
                let merged_slot = local_to_merged[sm.material_slot as usize];
                let start_tri = (sm.index_offset / 3) as usize;
                let tri_count = (sm.index_count / 3) as usize;
                for ti in start_tri..start_tri + tri_count {
                    let o = ti * 3;
                    let part_idx = face_to_part.get(ti).copied().unwrap_or(0);
                    all_tris.push((
                        part_idx,
                        merged_slot,
                        [
                            base_vertex + out.indices_u32[o],
                            base_vertex + out.indices_u32[o + 1],
                            base_vertex + out.indices_u32[o + 2],
                        ],
                    ));
                }
            }
            base_vertex += out.vertex_count;
        }

        // Stable sort by (material_slot, part_idx) so each material emits one contiguous submesh
        // and each part occupies one contiguous range inside each material submesh.
        all_tris.sort_by_key(|&(part_idx, slot, _)| (slot, part_idx));
        let mut indices_u32 = Vec::with_capacity(all_tris.len() * 3);
        let mut submeshes: Vec<SubmeshOutput> = Vec::new();
        let mut part_ranges: Vec<PartExportRange> = self
            .parts
            .iter()
            .map(|p| PartExportRange {
                part_id: p.id,
                name: p.name.clone(),
                normal_policy: p.normal_policy.clone(),
                ranges: Vec::new(),
            })
            .collect();

        let mut i = 0usize;
        while i < all_tris.len() {
            let slot = all_tris[i].1;
            let slot_start = indices_u32.len() as u32;
            while i < all_tris.len() && all_tris[i].1 == slot {
                let part_idx = all_tris[i].0;
                let part_start = indices_u32.len() as u32;
                while i < all_tris.len() && all_tris[i].1 == slot && all_tris[i].0 == part_idx {
                    let tri = all_tris[i].2;
                    indices_u32.extend_from_slice(&tri);
                    i += 1;
                }
                let count = indices_u32.len() as u32 - part_start;
                if count > 0 {
                    part_ranges[part_idx].ranges.push(PartMaterialRange {
                        material_slot: slot,
                        material_name: merged_slots[slot as usize].clone(),
                        index_offset: part_start,
                        index_count: count,
                    });
                }
            }
            let slot_count = indices_u32.len() as u32 - slot_start;
            submeshes.push(SubmeshOutput {
                index_offset: slot_start,
                index_count: slot_count,
                vertex_count: base_vertex,
                topology: PrimitiveTopology::TriangleList,
                material_slot: slot,
            });
        }

        let indices = if indices_u32.is_empty() {
            IndexOutput::None
        } else if all_u16 && base_vertex <= u16::MAX as u32 {
            IndexOutput::U16(indices_u32.iter().map(|&x| x as u16).collect())
        } else {
            IndexOutput::U32(indices_u32)
        };

        let channels = match output_mode {
            OutputMode::Interleaved => Vec::new(),
            OutputMode::Separate | OutputMode::InterleavedWithChannels => pack_channels(
                &exported_channels,
                &positions,
                &normals,
                &tangents,
                &uvs,
                &color,
            ),
        };

        Ok(AssemblyExportResult {
            built: BuiltMesh {
                vertex_count: base_vertex,
                layout: layout.ok_or_else(|| {
                    KernelError::precondition("assembly", "assembly has no alive faces to export")
                })?,
                interleaved,
                channels,
                indices,
                submeshes,
                material_slots: merged_slots,
                aabb,
                diagnostics,
            },
            part_ranges,
            used_single_exporter_fast_path,
        })
    }
}

/// Rename a `part:<old_name>` tag in-place without touching any vertex, face, edge, or channel data.
pub fn rename_part_tag(
    mesh: &mut EditMesh,
    old_name: &str,
    new_name: &str,
) -> Result<(), KernelError> {
    validate_part_name(old_name)?;
    validate_part_name(new_name)?;
    let old_tag = part_tag_name(old_name);
    let new_tag = part_tag_name(new_name);
    let idx = mesh.find_tag_index(&old_tag);
    if idx < 0 {
        return Err(KernelError::selection_empty(
            "part",
            format!("part tag '{old_tag}' not found"),
        ));
    }
    if old_tag != new_tag && mesh.find_tag_index(&new_tag) >= 0 {
        return Err(KernelError::precondition(
            "part",
            format!("part tag '{new_tag}' already exists"),
        ));
    }
    mesh.tag_names[idx as usize] = new_tag;
    Ok(())
}

/// Options controlling attribute- and group-preserving mesh import / lift.
#[derive(Debug, Clone)]
pub struct ImportMeshOptions {
    pub part_name: Option<String>,
    pub translate: Vec3,
    pub attribution: Attribution,
    pub preserve_groups: bool,
}

impl Default for ImportMeshOptions {
    fn default() -> Self {
        Self {
            part_name: None,
            translate: [0.0; 3],
            attribution: Attribution::default(),
            preserve_groups: true,
        }
    }
}

/// Import an `EditMesh` into `dst`, preserving materials, tags, bake/part groups, labels, roles,
/// face/edge intent flags (with `merge_flags` for finite creases), and all corner channels.
pub fn import_mesh_into(
    dst: &mut EditMesh,
    source: &EditMesh,
    opts: &ImportMeshOptions,
) -> Result<PartMetadata, KernelError> {
    if let Some(ref name) = opts.part_name {
        validate_part_name(name)?;
    }
    let part_tag = opts.part_name.as_deref().map(part_tag_name);
    let part_tag_idx = part_tag.as_deref().map(|t| dst.tag_index(t, true));
    let f_start = dst.face_high_water as usize;
    let v_start = dst.vertex_high_water as usize;
    let face_count = append_mesh(dst, source, opts.translate, opts.attribution)?;
    let f_end = dst.face_high_water as usize;
    let v_end = dst.vertex_high_water as usize;

    if !opts.preserve_groups {
        let strip_indices: Vec<usize> = dst
            .tag_names
            .iter()
            .enumerate()
            .filter(|(_, n)| n.starts_with("bake:") || n.starts_with("group:"))
            .map(|(i, _)| i)
            .collect();
        for f in f_start..f_end {
            if !dst.is_face_alive(f as i32) {
                continue;
            }
            for &ti in &strip_indices {
                let word = ti >> 5;
                let mask = !(1u32 << (ti & 31));
                dst.f_tags[f * dst.tag_words + word] &= mask;
            }
        }
    }
    if let Some(ti) = part_tag_idx {
        for f in f_start..f_end {
            if dst.is_face_alive(f as i32) {
                dst.add_tag(f as i32, ti);
            }
        }
    }
    Ok(PartMetadata {
        id: 0,
        name: opts.part_name.clone().unwrap_or_default(),
        tag_name: part_tag.unwrap_or_default(),
        face_range: f_start..f_end,
        vertex_range: v_start..v_end,
        face_count,
        vertex_count: source.vertex_count(),
        normal_policy: None,
    })
}

/// Lift a triangle-list `MeshAsset` into `dst` via `shapes::lift_mesh_asset`, preserving named
/// material slots, optional per-triangle group tags, corner channels, and normal-break sharp edges.
#[allow(clippy::too_many_arguments)]
pub fn import_mesh_asset_into(
    dst: &mut EditMesh,
    positions: &[f32],
    tri_indices: &[u32],
    tri_materials: &[i32],
    material_names: &[String],
    face_groups: Option<&[String]>,
    normals: Option<&[f32]>,
    channel_kinds: &[CornerChannelKind],
    channel_data: &[f32],
    opts: &ImportMeshOptions,
) -> Result<PartMetadata, KernelError> {
    if positions.len() % 3 != 0 || positions.iter().any(|v| !v.is_finite()) {
        return Err(KernelError::invalid_value(
            "positions",
            "positions must be finite xyz triples",
        ));
    }
    let tri_count = tri_materials.len();
    if tri_indices.len() != tri_count * 3 {
        return Err(KernelError::invalid_value(
            "tri_indices",
            "tri_indices length must equal 3 * tri_materials length",
        ));
    }
    let vert_count = positions.len() / 3;
    if let Some(groups) = face_groups {
        if groups.len() != tri_count {
            return Err(KernelError::invalid_value(
                "face_groups",
                "face_groups length must match tri_materials length",
            ));
        }
    }
    let mat_limit = if material_names.is_empty() {
        1i32
    } else {
        material_names.len() as i32
    };
    for (t, &m) in tri_materials.iter().enumerate() {
        if m < 0 || m >= mat_limit {
            return Err(KernelError::invalid_value(
                "tri_materials",
                format!("triangle {t} material index {m} out of range [0, {mat_limit})"),
            ));
        }
    }
    for (k, &idx) in tri_indices.iter().enumerate() {
        if idx as usize >= vert_count {
            return Err(KernelError::invalid_value(
                "tri_indices",
                format!("index {k} ({idx}) out of range [0, {vert_count})"),
            ));
        }
    }

    // Filter collapsed triangles in lockstep so per-triangle group tags never drift.
    let mut kept_indices = Vec::with_capacity(tri_indices.len());
    let mut kept_materials = Vec::with_capacity(tri_count);
    let mut kept_groups: Vec<&str> = Vec::with_capacity(tri_count);
    for t in 0..tri_count {
        let r0 = tri_indices[t * 3] as usize;
        let r1 = tri_indices[t * 3 + 1] as usize;
        let r2 = tri_indices[t * 3 + 2] as usize;
        let key = |r: usize| {
            [
                (positions[r * 3] + 0.0f32).to_bits(),
                (positions[r * 3 + 1] + 0.0f32).to_bits(),
                (positions[r * 3 + 2] + 0.0f32).to_bits(),
            ]
        };
        let (k0, k1, k2) = (key(r0), key(r1), key(r2));
        if k0 == k1 || k1 == k2 || k2 == k0 {
            continue;
        }
        kept_indices.extend_from_slice(&[r0 as u32, r1 as u32, r2 as u32]);
        kept_materials.push(tri_materials[t]);
        if let Some(groups) = face_groups {
            kept_groups.push(groups[t].as_str());
        }
    }

    let mut temp = EditMesh::new();
    if !material_names.is_empty() {
        temp.material_names = material_names.to_vec();
    }
    let _report = lift_mesh_asset(
        &mut temp,
        positions,
        &kept_indices,
        &kept_materials,
        normals,
        channel_kinds,
        channel_data,
        opts.attribution,
    )?;
    if opts.preserve_groups && face_groups.is_some() {
        let faces = temp.faces();
        for (fi, &g_name) in faces.iter().zip(&kept_groups) {
            if !g_name.is_empty() {
                let ti = temp.tag_index(&format!("group:{g_name}"), true);
                temp.add_tag(*fi, ti);
            }
        }
    }
    import_mesh_into(dst, &temp, opts)
}

/// Result of a domain-scoped local affine transform.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TransformSelectionReport {
    pub domain: Domain,
    pub selected_count: usize,
    pub transformed_vertices: usize,
    pub flipped_winding: bool,
    pub determinant: f64,
}

/// Apply a non-singular 3x4 row-major affine transform strictly to elements matching `selector`.
pub fn transform_selection_affine(
    mesh: &mut EditMesh,
    selector: &SelectorNode,
    cardinality: Cardinality,
    matrix12: [f64; 12],
    pivot: Option<Vec3>,
    require_isolated: bool,
) -> Result<TransformSelectionReport, KernelError> {
    transform_selection_with_context(
        mesh,
        selector,
        cardinality,
        matrix12,
        pivot,
        require_isolated,
        None,
    )
}

/// Context-aware variant supporting logical part-name aliases.
pub fn transform_selection_with_context(
    mesh: &mut EditMesh,
    selector: &SelectorNode,
    cardinality: Cardinality,
    matrix12: [f64; 12],
    pivot: Option<Vec3>,
    require_isolated: bool,
    aliases: Option<&PartAliases>,
) -> Result<TransformSelectionReport, KernelError> {
    let domain = validate_node(selector)?;
    let transform = WeightedTransform::from_matrix(matrix12, pivot)?;
    let selected = resolve_selector_with_context(mesh, selector, cardinality, aliases)?;
    let mut vert_set = HashSet::new();
    let mut verts = Vec::new();
    let mut selected_face_set = HashSet::new();
    match domain {
        Domain::Face => {
            for &f in &selected {
                selected_face_set.insert(f);
                for v in mesh.face_vertices(f) {
                    if vert_set.insert(v) {
                        verts.push(v);
                    }
                }
            }
        }
        Domain::Edge => {
            for &e in &selected {
                for v in mesh.edge_vertices(e) {
                    if vert_set.insert(v) {
                        verts.push(v);
                    }
                }
            }
        }
        Domain::Vert => {
            for &v in &selected {
                if vert_set.insert(v) {
                    verts.push(v);
                }
            }
        }
    }
    if require_isolated {
        for f in mesh.faces() {
            if domain == Domain::Face && selected_face_set.contains(&f) {
                continue;
            }
            if domain == Domain::Face {
                if mesh.face_vertices(f).iter().any(|v| vert_set.contains(v)) {
                    return Err(KernelError::precondition(
                        "selection",
                        "local transform shares vertices with unselected faces",
                    ));
                }
            } else {
                let f_verts = mesh.face_vertices(f);
                let hits = f_verts.iter().filter(|v| vert_set.contains(v)).count();
                if hits > 0 && hits != f_verts.len() {
                    return Err(KernelError::precondition(
                        "selection",
                        "local transform partially touches unselected faces",
                    ));
                }
            }
        }
    }
    let det = transform.determinant();
    let transformed_vertices = transform_vertices_plain(mesh, &verts, transform)?;
    Ok(TransformSelectionReport {
        domain,
        selected_count: selected.len(),
        transformed_vertices,
        flipped_winding: det < 0.0 && transformed_vertices > 0,
        determinant: det,
    })
}
