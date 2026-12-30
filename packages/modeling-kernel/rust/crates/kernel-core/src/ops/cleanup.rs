//! Cleanup, edge/face rewriting, repair, and part-attribute operators over `EditMesh`.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap, HashSet};

use crate::error::KernelError;
use crate::mesh::geom::{
    cross, dot, face_area, face_centroid, face_normal, faces_volume_about, length, newell,
    normalize, sub, Vec3,
};
use crate::mesh::rewrite::{
    merge_flags, remove_isolated_vertices, rewrite_faces, rewrite_faces_with_origin,
    rewrite_faces_with_parent, set_edge_intent_flag, triangulate_loop, with_crease, CornerSource,
    FaceRewrite,
};
use crate::mesh::{
    EditMesh, CHANNEL_COUNT, EDGE_SEAM, EDGE_SHARP, FACE_FLOAT, FACE_ROLE_MASK, FACE_ROLE_SHIFT,
    NONE,
};
use crate::ops::region::{region_groups, RegionMode};
use crate::ops::soft::OpBudget;
use crate::ops::wave2::flip_faces;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum PartRole {
    Form = 0,
    Detail = 1,
    Tool = 2,
}

impl PartRole {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Form),
            1 => Some(Self::Detail),
            2 => Some(Self::Tool),
            _ => None,
        }
    }
}

#[derive(Clone, Copy)]
pub enum EditIntent {
    Role(PartRole),
    Float(bool),
    Seam(bool),
    Crease(f64),
}

impl EditIntent {
    pub fn crease(sharpness: f64) -> Result<Self, KernelError> {
        if sharpness.is_nan() || sharpness < 0.0 {
            return Err(KernelError::invalid_value(
                "sharpness",
                "must be 0 or greater (Infinity allowed)",
            ));
        }
        Ok(Self::Crease(sharpness))
    }

    pub fn apply(self, flags: u8) -> u8 {
        match self {
            Self::Role(role) => (flags & !FACE_ROLE_MASK) | ((role as u8) << FACE_ROLE_SHIFT),
            Self::Float(true) => flags | FACE_FLOAT,
            Self::Float(false) => flags & !FACE_FLOAT,
            Self::Seam(on) => set_edge_intent_flag(flags, EDGE_SEAM, on),
            Self::Crease(sharpness) => with_crease(flags, sharpness),
        }
    }
}

pub fn mark_part_role(mesh: &mut EditMesh, faces: &[i32], role: PartRole) -> usize {
    let edit = EditIntent::Role(role);
    for &f in faces {
        if mesh.is_face_alive(f) {
            let flags = &mut mesh.f_flags[f as usize];
            *flags = edit.apply(*flags);
        }
    }
    faces.len()
}

pub fn mark_float(mesh: &mut EditMesh, faces: &[i32], floating: bool) -> usize {
    let edit = EditIntent::Float(floating);
    for &f in faces {
        if mesh.is_face_alive(f) {
            let flags = &mut mesh.f_flags[f as usize];
            *flags = edit.apply(*flags);
        }
    }
    faces.len()
}

pub fn mark_crease(
    mesh: &mut EditMesh,
    edges: &[i32],
    sharpness: f64,
) -> Result<usize, KernelError> {
    let edit = EditIntent::crease(sharpness)?;
    for &e in edges {
        if mesh.is_edge_alive(e) {
            let flags = &mut mesh.e_flags[e as usize];
            *flags = edit.apply(*flags);
        }
    }
    Ok(edges.len())
}

pub fn bake_groups(
    mesh: &mut EditMesh,
    faces: &[i32],
    parts: &[(String, String)],
    prefix: &str,
) -> usize {
    let mut tagged = 0usize;
    let part_indices: Vec<(i32, i32)> = parts
        .iter()
        .map(|(part_tag, group_name)| {
            let p_idx = mesh.find_tag_index(part_tag);
            let g_idx = mesh.tag_index(&format!("{prefix}{group_name}"), true);
            (p_idx, g_idx)
        })
        .collect();
    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        for &(p_idx, g_idx) in &part_indices {
            if p_idx >= 0 && mesh.has_tag(f, p_idx) {
                mesh.add_tag(f, g_idx);
                tagged += 1;
                break;
            }
        }
    }
    tagged
}

pub struct OrientationReport {
    pub flipped: usize,
    pub open_components: usize,
}

pub fn orient_faces(mesh: &mut EditMesh, faces: &[i32]) -> Result<usize, KernelError> {
    Ok(orient_faces_report(mesh, faces)?.flipped)
}

pub fn orient_faces_report(
    mesh: &mut EditMesh,
    faces: &[i32],
) -> Result<OrientationReport, KernelError> {
    let touched: HashSet<i32> = faces.iter().copied().collect();
    let all = mesh.faces();
    let components = region_groups(mesh, &all, RegionMode::PerIsland);
    let mut reversed = Vec::new();
    let mut open_components = 0;
    for component in components {
        if !component.iter().any(|f| touched.contains(f)) {
            continue;
        }
        let closed = component.iter().all(|&f| {
            mesh.face_halves(f)
                .into_iter()
                .all(|h| mesh.h_face[(h ^ 1) as usize] != NONE)
        });
        if !closed {
            open_components += 1;
            continue;
        }
        let anchor = mesh.f_half[component[0] as usize];
        let pivot = mesh.position(mesh.h_vert[anchor as usize]);
        if faces_volume_about(mesh, component.iter().copied(), pivot) < 0.0 {
            reversed.extend(component);
        }
    }
    let flipped = flip_faces(mesh, &reversed)?;
    Ok(OrientationReport {
        flipped,
        open_components,
    })
}

pub fn triangulate_faces(mesh: &mut EditMesh, faces: &[i32]) -> Result<usize, KernelError> {
    Ok(triangulate_faces_report(mesh, faces, &mut -1)?.1)
}

pub fn triangulate_faces_report(
    mesh: &mut EditMesh,
    faces: &[i32],
    invalid_face: &mut i32,
) -> Result<(usize, usize), KernelError> {
    let mut rewrites = Vec::new();
    let mut triangles = 0usize;
    for &f in faces {
        if !mesh.is_face_alive(f) || mesh.f_len[f as usize] == 3 {
            continue;
        }
        let halves = mesh.face_halves(f);
        let mut start = 0usize;
        let p_start = mesh.position(mesh.h_vert[halves[0] as usize]);
        let mut best_p = p_start;
        for (i, &h) in halves.iter().enumerate().skip(1) {
            let p = mesh.position(mesh.h_vert[h as usize]);
            if (p[0] < best_p[0])
                || (p[0] == best_p[0]
                    && (p[1] < best_p[1] || (p[1] == best_p[1] && p[2] < best_p[2])))
            {
                best_p = p;
                start = i;
            }
        }
        let mut ordered = Vec::with_capacity(halves.len());
        ordered.extend_from_slice(&halves[start..]);
        ordered.extend_from_slice(&halves[..start]);
        let points: Vec<Vec3> = ordered
            .iter()
            .map(|&h| mesh.position(mesh.h_vert[h as usize]))
            .collect();
        let Some(indices) = triangulate_loop(&points) else {
            *invalid_face = f;
            return Err(KernelError::degenerate(
                "face",
                "every face can be triangulated by ear clipping in its best-fit plane",
            ));
        };
        let corners: Vec<CornerSource> = ordered
            .iter()
            .map(|&h| CornerSource::from_corner(mesh.h_vert[h as usize], h))
            .collect();
        let mut loops = Vec::with_capacity(indices.len() / 3);
        for tri in indices.chunks_exact(3) {
            loops.push(vec![
                corners[tri[0]].clone(),
                corners[tri[1]].clone(),
                corners[tri[2]].clone(),
            ]);
            triangles += 1;
        }
        rewrites.push(FaceRewrite { face: f, loops });
    }
    rewrite_faces(mesh, &rewrites)?;
    Ok((rewrites.len(), triangles))
}

#[derive(Default)]
struct DisjointFind(HashMap<i32, i32>);

impl DisjointFind {
    fn find(&mut self, x: i32) -> i32 {
        let mut r = x;
        while let Some(&p) = self.0.get(&r) {
            if p == r {
                break;
            }
            r = p;
        }
        self.0.insert(x, r);
        r
    }

    fn union(&mut self, a: i32, b: i32) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            self.0.insert(ra.max(rb), ra.min(rb));
        }
    }
}

pub struct DissolveReport {
    pub dissolved_edges: usize,
    pub merged: usize,
    pub swept: usize,
    pub swept_sharp: usize,
    pub bent: usize,
}

fn is_face_nonplanar(mesh: &EditMesh, f: i32, tolerance: f64) -> bool {
    let n = face_normal(mesh, f);
    let verts = mesh.face_vertices(f);
    let Some(&v0) = verts.first() else {
        return false;
    };
    let p0 = mesh.position(v0);
    let limit = tolerance * 10.0;
    verts
        .iter()
        .any(|&v| dot(sub(mesh.position(v), p0), n).abs() > limit)
}

pub fn dissolve_edges(mesh: &mut EditMesh, edges: &[i32]) -> Result<(usize, usize), KernelError> {
    let report = dissolve_edges_report(mesh, edges, 1e-5)?;
    Ok((report.dissolved_edges, report.merged))
}

pub fn dissolve_edges_report(
    mesh: &mut EditMesh,
    edges: &[i32],
    tolerance: f64,
) -> Result<DissolveReport, KernelError> {
    let mut uf = DisjointFind::default();
    let mut removed = 0usize;
    let selected: HashSet<i32> = edges.iter().copied().collect();
    for &e in edges {
        if !mesh.is_edge_alive(e) {
            continue;
        }
        let a = mesh.h_face[(e * 2) as usize];
        let b = mesh.h_face[(e * 2 + 1) as usize];
        if a == NONE || b == NONE || a == b {
            continue;
        }
        uf.union(a, b);
        removed += 1;
    }
    if removed == 0 {
        return Err(KernelError::no_effect(
            "dissolve",
            "the selection has an interior edge between two faces",
        ));
    }

    let mut members: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
    for &e in edges {
        for &h in &[e * 2, e * 2 + 1] {
            let f = mesh.h_face[h as usize];
            if f == NONE {
                continue;
            }
            let r = uf.find(f);
            let list = members.entry(r).or_default();
            if !list.contains(&f) {
                list.push(f);
            }
        }
    }

    let words = mesh.tag_words;
    let mut rewrites = Vec::new();
    let mut merged_tags = Vec::new();
    let mut touched_verts = HashSet::new();
    let mut swept = HashSet::new();

    for (root, faces) in members {
        if faces.len() < 2 {
            continue;
        }
        let mat0 = mesh.f_material[faces[0] as usize];
        if faces.iter().any(|&f| mesh.f_material[f as usize] != mat0) {
            return Err(KernelError::invalid_value(
                "material",
                "the dissolved faces share one material slot",
            ));
        }
        let inside: HashSet<i32> = faces.iter().copied().collect();
        let mut next_of: HashMap<i32, i32> = HashMap::new();
        for &f in &faces {
            for h in mesh.face_halves(f) {
                let v = mesh.h_vert[h as usize];
                touched_verts.insert(v);
                let opp = mesh.h_face[(h ^ 1) as usize];
                if opp != NONE && inside.contains(&opp) {
                    let e = h >> 1;
                    if !selected.contains(&e) {
                        swept.insert(e);
                    }
                    continue;
                }
                if next_of.insert(v, h).is_some() {
                    return Err(KernelError::precondition(
                        "dissolve",
                        "the merged boundary visits each vertex once",
                    ));
                }
            }
        }
        let Some(&first_h) = next_of.values().min() else {
            continue;
        };
        let mut lp = Vec::new();
        let mut h = first_h;
        while lp.len() <= next_of.len() {
            let v = mesh.h_vert[h as usize];
            lp.push(CornerSource::from_corner(v, h));
            let nv = mesh.h_vert[mesh.h_next[h as usize] as usize];
            let Some(&nh) = next_of.get(&nv) else {
                return Err(KernelError::precondition(
                    "dissolve",
                    "the merged region has one boundary loop (n-gons cannot hold holes)",
                ));
            };
            h = nh;
            if h == first_h {
                break;
            }
        }
        if lp.len() != next_of.len() || lp.len() < 3 {
            return Err(KernelError::precondition(
                "dissolve",
                "the merged region has one boundary loop (n-gons cannot hold holes)",
            ));
        }
        let mut tags = vec![0u32; words];
        for &f in &faces {
            let fu = f as usize;
            for w in 0..words {
                tags[w] |= mesh.f_tags[fu * words + w];
            }
        }
        merged_tags.push(tags);
        rewrites.push(FaceRewrite {
            face: root,
            loops: vec![lp],
        });
        for &f in &faces {
            if f != root {
                rewrites.push(FaceRewrite {
                    face: f,
                    loops: Vec::new(),
                });
            }
        }
    }

    let swept_sharp = swept
        .iter()
        .filter(|&&e| (mesh.e_flags[e as usize] & EDGE_SHARP) != 0)
        .count();
    let created = rewrite_faces(mesh, &rewrites)?;
    let mut merged = 0usize;
    let mut bent = 0usize;
    let mut tag_idx = 0usize;
    for group in created {
        if let Some(&nf) = group.first() {
            if let Some(tags) = merged_tags.get(tag_idx) {
                for w in 0..words {
                    mesh.f_tags[(nf as usize) * words + w] = tags[w];
                }
            }
            if is_face_nonplanar(mesh, nf, tolerance) {
                bent += 1;
            }
            tag_idx += 1;
            merged += 1;
        }
    }
    remove_isolated_vertices(mesh, touched_verts);
    Ok(DissolveReport {
        dissolved_edges: removed,
        merged,
        swept: swept.len(),
        swept_sharp,
        bent,
    })
}

pub fn split_edges(mesh: &mut EditMesh, edges: &[i32]) -> Result<usize, KernelError> {
    Ok(split_edges_report(mesh, edges)?.0)
}

pub fn split_edges_report(
    mesh: &mut EditMesh,
    edges: &[i32],
) -> Result<(usize, usize), KernelError> {
    let cut: HashSet<i32> = edges
        .iter()
        .copied()
        .filter(|&e| mesh.is_edge_alive(e) && !mesh.is_boundary_edge(e))
        .collect();
    if cut.is_empty() {
        return Err(KernelError::no_effect(
            "split",
            "the selection has an interior edge",
        ));
    }
    let pairs: Vec<[i32; 2]> = cut.iter().map(|&e| mesh.edge_vertices(e)).collect();
    let mut touched = HashSet::new();
    for &[a, b] in &pairs {
        touched.insert(a);
        touched.insert(b);
    }
    let mut corners: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
    for f in mesh.faces() {
        for h in mesh.face_halves(f) {
            let v = mesh.h_vert[h as usize];
            if touched.contains(&v) {
                corners.entry(v).or_default().push(h);
            }
        }
    }
    let mut fans = DisjointFind::default();
    for list in corners.values() {
        for &h in list {
            if cut.contains(&(h >> 1)) || mesh.h_face[(h ^ 1) as usize] == NONE {
                continue;
            }
            fans.union(h, mesh.h_next[(h ^ 1) as usize]);
        }
    }
    let mut vert_of: HashMap<i32, i32> = HashMap::new();
    let mut origin: HashMap<i32, i32> = HashMap::new();
    let mut new_verts = 0usize;
    for (v, list) in corners {
        let mut roots: Vec<i32> = list.iter().map(|&h| fans.find(h)).collect();
        roots.sort_unstable();
        roots.dedup();
        for (i, r) in roots.into_iter().enumerate() {
            if i == 0 {
                vert_of.insert(r, v);
            } else {
                let p = mesh.position(v);
                let copy = mesh.add_vertex(p[0], p[1], p[2])?;
                vert_of.insert(r, copy);
                origin.insert(copy, v);
                new_verts += 1;
            }
        }
    }
    if new_verts == 0 {
        return Err(KernelError::no_effect(
            "split",
            "the cut reaches a boundary or closes a loop",
        ));
    }
    let mut rewrites = Vec::new();
    for f in mesh.faces() {
        let halves = mesh.face_halves(f);
        let mut changed = false;
        let mut lp = Vec::with_capacity(halves.len());
        for &h in &halves {
            let v = mesh.h_vert[h as usize];
            let nv = if touched.contains(&v) {
                let r = fans.find(h);
                vert_of.get(&r).copied().unwrap_or(v)
            } else {
                v
            };
            if nv != v {
                changed = true;
            }
            lp.push(CornerSource::from_corner(nv, h));
        }
        if changed {
            rewrites.push(FaceRewrite {
                face: f,
                loops: vec![lp],
            });
        }
    }
    rewrite_faces_with_origin(mesh, &rewrites, &origin)?;
    let joined = pairs
        .iter()
        .filter(|&&[a, b]| {
            let h = mesh.find_half(a, b);
            h != NONE && !mesh.is_boundary_edge(h >> 1)
        })
        .count();
    Ok((new_verts, joined))
}

#[derive(PartialEq, Eq, Hash)]
struct FaceAttrKey {
    material: i32,
    label: i32,
    role: i32,
    flags: u8,
    tags: Vec<u32>,
}

fn face_attr_key(mesh: &EditMesh, f: i32) -> FaceAttrKey {
    let fu = f as usize;
    let w = mesh.tag_words;
    FaceAttrKey {
        material: mesh.f_material[fu],
        label: mesh.f_label[fu],
        role: mesh.f_role[fu],
        flags: mesh.f_flags[fu],
        tags: mesh.f_tags[fu * w..(fu + 1) * w].to_vec(),
    }
}

fn corners_match(mesh: &EditMesh, h: i32, k: i32) -> bool {
    const EPS: f32 = 1e-5;
    for ch in mesh.channels.iter().flatten() {
        let s1 = ch.set.get(h as usize).copied().unwrap_or(0) != 0;
        let s2 = ch.set.get(k as usize).copied().unwrap_or(0) != 0;
        if s1 != s2 {
            return false;
        }
        if !s1 {
            continue;
        }
        let d = ch.dim;
        for c in 0..d {
            if (ch.values[h as usize * d + c] - ch.values[k as usize * d + c]).abs() > EPS {
                return false;
            }
        }
    }
    true
}

fn corners_linear(mesh: &EditMesh, prev: i32, at: i32, next: i32, t: f64) -> bool {
    const EPS: f64 = 1e-5;
    for ch in mesh.channels.iter().flatten() {
        let sa = ch.set.get(prev as usize).copied().unwrap_or(0) != 0;
        let sm = ch.set.get(at as usize).copied().unwrap_or(0) != 0;
        let sb = ch.set.get(next as usize).copied().unwrap_or(0) != 0;
        if !sa || !sm || !sb {
            if sm {
                return false;
            }
            continue;
        }
        let d = ch.dim;
        for c in 0..d {
            let a = ch.values[prev as usize * d + c] as f64;
            let m = ch.values[at as usize * d + c] as f64;
            let b = ch.values[next as usize * d + c] as f64;
            let expected = a + (b - a) * t;
            if (m - expected).abs() > EPS {
                return false;
            }
        }
    }
    true
}

fn remove_collinear_vertices(
    mesh: &mut EditMesh,
    initial_faces: &[i32],
    distance: f64,
) -> Result<usize, KernelError> {
    let mut removed = 0usize;
    let mut current: BTreeSet<i32> = initial_faces.iter().copied().collect();
    let d2 = distance * distance;
    for _pass in 0..64 {
        let mut around: HashMap<i32, Vec<i32>> = HashMap::new();
        for f in mesh.faces() {
            for h in mesh.face_halves(f) {
                around.entry(mesh.h_vert[h as usize]).or_default().push(h);
            }
        }
        let mut touched: HashSet<i32> = HashSet::new();
        let mut drops: BTreeMap<i32, HashSet<i32>> = BTreeMap::new();
        let mut joined: Vec<(i32, i32, u8)> = Vec::new();
        let mut cand_set: BTreeSet<i32> = BTreeSet::new();
        for &f in &current {
            if mesh.is_face_alive(f) {
                for v in mesh.face_vertices(f) {
                    cand_set.insert(v);
                }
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
            if !corners.iter().all(|&h| current.contains(&mesh.h_face[h as usize])) {
                continue;
            }
            let mut neighbors: BTreeSet<i32> = BTreeSet::new();
            for &h in corners {
                neighbors.insert(mesh.h_vert[mesh.h_next[h as usize] as usize]);
                neighbors.insert(mesh.h_vert[mesh.h_prev[h as usize] as usize]);
            }
            if neighbors.len() != 2 {
                continue;
            }
            let mut it = neighbors.into_iter();
            let a = it.next().unwrap();
            let b = it.next().unwrap();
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
            let off = sub(sub(pv, pa), [d[0] * t, d[1] * t, d[2] * t]);
            if dot(off, off) > d2 {
                continue;
            }
            let ha = mesh.find_half(a, v);
            let hb = mesh.find_half(v, b);
            if ha == NONE || hb == NONE {
                continue;
            }
            let flags_a = mesh.e_flags[(ha >> 1) as usize];
            if flags_a != mesh.e_flags[(hb >> 1) as usize] {
                continue;
            }
            let fits = corners.iter().all(|&h| {
                let f = mesh.h_face[h as usize];
                let len = mesh.f_len[f as usize] as usize;
                let dropping = drops.get(&f).map_or(0, |s| s.len());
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
            joined.push((a, b, flags_a));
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
                let lp = mesh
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
        let created = rewrite_faces(mesh, &rewrites)?;
        for &(a, b, flags) in &joined {
            let h = mesh.find_half(a, b);
            if h != NONE {
                mesh.e_flags[(h >> 1) as usize] = flags;
            }
        }
        let mut next = current.clone();
        for rw in &rewrites {
            next.remove(&rw.face);
        }
        for list in &created {
            for &g in list {
                next.insert(g);
            }
        }
        current = next;
        let mut dropped: BTreeSet<i32> = BTreeSet::new();
        for vs in drops.values() {
            dropped.extend(vs.iter().copied());
        }
        for v in &dropped {
            mesh.remove_vertex(*v);
        }
        removed += dropped.len();
    }
    Ok(removed)
}

/// Structured report for `cleanup_planar_report_with_budget`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CleanupPlanarReport {
    pub merged_groups: usize,
    pub removed_collinear_verts: usize,
}

pub fn cleanup_planar(
    mesh: &mut EditMesh,
    faces: &[i32],
    tolerance: f64,
) -> Result<(usize, usize), KernelError> {
    let rep = cleanup_planar_report_with_budget(mesh, faces, tolerance, &OpBudget::default())?;
    Ok((rep.merged_groups, rep.removed_collinear_verts))
}

pub fn cleanup_planar_report_with_budget(
    mesh: &mut EditMesh,
    faces: &[i32],
    tolerance: f64,
    budget: &OpBudget<'_>,
) -> Result<CleanupPlanarReport, KernelError> {
    budget.validate("cleanup.planar")?;
    budget.check_cancel("cleanup.planar")?;
    budget.check_faces("cleanup.planar", mesh.face_count())?;
    if !tolerance.is_finite() || tolerance <= 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance must be finite and > 0",
        ));
    }
    let dist = tolerance * 10.0;
    let allowed: HashSet<i32> = faces.iter().copied().collect();
    let mut order: Vec<(i32, f64)> = faces
        .iter()
        .copied()
        .filter(|&f| mesh.is_face_alive(f))
        .map(|f| (f, face_area(mesh, f)))
        .collect();
    order.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut visited = HashSet::new();
    let mut rewrites = Vec::new();
    let mut kept_faces = Vec::new();
    let mut merged_groups = 0usize;
    let mut touched_verts = HashSet::new();

    for (seed, _) in order {
        budget.check_cancel("cleanup.planar")?;
        if !mesh.is_face_alive(seed) || visited.contains(&seed) {
            continue;
        }
        visited.insert(seed);
        let key = face_attr_key(mesh, seed);
        let plane_n = face_normal(mesh, seed);
        let plane_p0 = face_centroid(mesh, seed);
        let seed_verts = mesh.face_vertices(seed);

        let mut group = vec![seed];
        let mut group_set: HashSet<i32> = HashSet::from([seed]);
        let mut group_verts: HashSet<i32> = seed_verts.into_iter().collect();

        let mut queue = std::collections::VecDeque::new();
        let enqueue = |mesh: &EditMesh,
                       f: i32,
                       visited: &HashSet<i32>,
                       allowed: &HashSet<i32>,
                       key: &FaceAttrKey,
                       queue: &mut std::collections::VecDeque<i32>| {
            for h in mesh.face_halves(f) {
                let nb = mesh.h_face[(h ^ 1) as usize];
                if nb != NONE
                    && allowed.contains(&nb)
                    && !visited.contains(&nb)
                    && face_attr_key(mesh, nb) == *key
                {
                    queue.push_back(nb);
                }
            }
        };
        enqueue(mesh, seed, &visited, &allowed, &key, &mut queue);

        while let Some(nb) = queue.pop_front() {
            if visited.contains(&nb) || group_set.contains(&nb) {
                continue;
            }
            if dot(face_normal(mesh, nb), plane_n) <= 0.0 {
                continue;
            }
            let nb_halves = mesh.face_halves(nb);
            let planar_ok = nb_halves.iter().all(|&nh| {
                dot(
                    sub(mesh.position(mesh.h_vert[nh as usize]), plane_p0),
                    plane_n,
                )
                .abs()
                    <= dist
            });
            if !planar_ok {
                continue;
            }
            let shared: Vec<bool> = nb_halves
                .iter()
                .map(|&nh| group_set.contains(&mesh.h_face[(nh ^ 1) as usize]))
                .collect();
            let runs = (0..shared.len())
                .filter(|&i| shared[i] && !shared[(i + shared.len() - 1) % shared.len()])
                .count();
            if runs != 1 || shared.iter().all(|&s| s) {
                continue;
            }
            let mut on_path = HashSet::new();
            let mut edge_ok = true;
            for (i, &nh) in nb_halves.iter().enumerate() {
                if !shared[i] {
                    continue;
                }
                if mesh.e_flags[(nh >> 1) as usize] != 0 {
                    edge_ok = false;
                    break;
                }
                let twin = nh ^ 1;
                if !corners_match(mesh, nh, mesh.h_next[twin as usize])
                    || !corners_match(mesh, mesh.h_next[nh as usize], twin)
                {
                    edge_ok = false;
                    break;
                }
                on_path.insert(mesh.h_vert[nh as usize]);
                on_path.insert(mesh.h_vert[twin as usize]);
            }
            if !edge_ok {
                continue;
            }
            if nb_halves.iter().any(|&nh| {
                let v = mesh.h_vert[nh as usize];
                !on_path.contains(&v) && group_verts.contains(&v)
            }) {
                continue;
            }
            visited.insert(nb);
            group_set.insert(nb);
            group.push(nb);
            for &nh in &nb_halves {
                group_verts.insert(mesh.h_vert[nh as usize]);
            }
            enqueue(mesh, nb, &visited, &allowed, &key, &mut queue);
        }

        if group.len() == 1 {
            kept_faces.push(seed);
            continue;
        }
        group.sort_unstable();
        let mut start_of: HashMap<i32, i32> = HashMap::new();
        let mut boundary_ok = true;
        for &f in &group {
            for h in mesh.face_halves(f) {
                if group_set.contains(&mesh.h_face[(h ^ 1) as usize]) {
                    continue;
                }
                let v = mesh.h_vert[h as usize];
                if start_of.insert(v, h).is_some() {
                    boundary_ok = false;
                    break;
                }
            }
            if !boundary_ok {
                break;
            }
        }
        if !boundary_ok {
            return Err(KernelError::degenerate(
                "faces",
                "every merged planar group has one boundary loop",
            ));
        }
        if let Some(&first) = start_of.values().min() {
            let mut lp = Vec::with_capacity(start_of.len());
            let mut h = first;
            while lp.len() <= start_of.len() {
                let v = mesh.h_vert[h as usize];
                lp.push(CornerSource::from_corner(v, h));
                let nv = mesh.h_vert[mesh.h_next[h as usize] as usize];
                let Some(&nh) = start_of.get(&nv) else {
                    break;
                };
                h = nh;
                if h == first {
                    break;
                }
            }
            if lp.len() != start_of.len() || lp.len() < 3 {
                return Err(KernelError::degenerate(
                    "faces",
                    "every merged planar group has one boundary loop",
                ));
            }
            for &f in &group {
                for v in mesh.face_vertices(f) {
                    touched_verts.insert(v);
                }
            }
            let root = group[0];
            rewrites.push(FaceRewrite {
                face: root,
                loops: vec![lp],
            });
            for &f in &group[1..] {
                rewrites.push(FaceRewrite {
                    face: f,
                    loops: Vec::new(),
                });
            }
            merged_groups += 1;
        }
    }

    let mut active_faces = kept_faces;
    if !rewrites.is_empty() {
        let created = rewrite_faces(mesh, &rewrites)?;
        for list in &created {
            active_faces.extend(list.iter().copied());
        }
        remove_isolated_vertices(mesh, touched_verts);
    }
    let removed_verts = remove_collinear_vertices(mesh, &active_faces, dist)?;
    let _ = merge_flags;
    let _ = CHANNEL_COUNT;
    Ok(CleanupPlanarReport {
        merged_groups,
        removed_collinear_verts: removed_verts,
    })
}

#[inline]
fn quad_planarity(p: [Vec3; 4]) -> f64 {
    let u = sub(p[2], p[0]);
    let v = sub(p[3], p[1]);
    let n = cross(u, v);
    let l = length(n);
    let diag = length(u).max(length(v));
    if !(l > 0.0) || !(diag > 0.0) {
        return f64::INFINITY;
    }
    dot(sub(p[1], p[0]), n).abs() / l / diag
}

pub struct CleanupQuadsReport {
    pub paired: usize,
    pub quads: usize,
    pub triangles: usize,
    pub polygons: usize,
    pub quad_area_ratio: f64,
    pub planarity_p99: f64,
    pub regular_valence: f64,
    pub high_valence: usize,
}

#[derive(Clone, Copy)]
struct QuadHeapEntry {
    free_count: usize,
    score: f64,
    edge: i32,
    tri: i32,
}

impl PartialEq for QuadHeapEntry {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}
impl Eq for QuadHeapEntry {}
impl PartialOrd for QuadHeapEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for QuadHeapEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        // Reverse order for BinaryHeap (min-heap)
        other
            .free_count
            .cmp(&self.free_count)
            .then_with(|| other.score.total_cmp(&self.score))
            .then_with(|| other.edge.cmp(&self.edge))
            .then_with(|| other.tri.cmp(&self.tri))
    }
}

pub fn cleanup_quads(
    mesh: &mut EditMesh,
    faces: &[i32],
    max_angle_deg: f64,
    max_planarity: f64,
) -> Result<usize, KernelError> {
    Ok(cleanup_quads_report(mesh, faces, max_angle_deg, max_planarity)?.paired)
}

pub fn cleanup_quads_report(
    mesh: &mut EditMesh,
    faces: &[i32],
    max_angle_deg: f64,
    max_planarity: f64,
) -> Result<CleanupQuadsReport, KernelError> {
    if !max_angle_deg.is_finite() || !(0.0..90.0).contains(&max_angle_deg) {
        return Err(KernelError::invalid_value(
            "maxAngle",
            "maxAngle is in [0, 90)",
        ));
    }
    if !max_planarity.is_finite() || max_planarity < 0.0 {
        return Err(KernelError::invalid_value(
            "maxPlanarity",
            "maxPlanarity is finite and >= 0",
        ));
    }
    const STRAIGHT_CORNER: f64 = -0.9848;
    let before_faces: HashSet<i32> = mesh.faces().into_iter().collect();
    let min_dot = max_angle_deg.to_radians().cos();
    let mut allowed_vec: Vec<i32> = faces
        .iter()
        .copied()
        .filter(|&f| mesh.is_face_alive(f) && mesh.f_len[f as usize] == 3)
        .collect();
    allowed_vec.sort_unstable();
    allowed_vec.dedup();
    let allowed: HashSet<i32> = allowed_vec.iter().copied().collect();

    struct Cand {
        e: i32,
        f: i32,
        g: i32,
        score: f64,
        lp: Vec<CornerSource>,
    }
    let mut cands: Vec<Cand> = Vec::new();
    for &f in &allowed_vec {
        let nf = face_normal(mesh, f);
        for h in mesh.face_halves(f) {
            let twin = h ^ 1;
            let g = mesh.h_face[twin as usize];
            if g == NONE || g <= f || !allowed.contains(&g) {
                continue;
            }
            let e = h >> 1;
            if mesh.e_flags[e as usize] != 0 || face_attr_key(mesh, f) != face_attr_key(mesh, g) {
                continue;
            }
            if !corners_match(mesh, h, mesh.h_next[twin as usize])
                || !corners_match(mesh, mesh.h_next[h as usize], twin)
            {
                continue;
            }
            let ng = face_normal(mesh, g);
            let bend = dot(nf, ng);
            if bend < min_dot {
                continue;
            }
            let f_apex = mesh.h_next[mesh.h_next[h as usize] as usize];
            let g_apex = mesh.h_next[mesh.h_next[twin as usize] as usize];
            let lp = vec![
                CornerSource::from_corner(mesh.h_vert[h as usize], h),
                CornerSource::from_corner(mesh.h_vert[g_apex as usize], g_apex),
                CornerSource::from_corner(
                    mesh.h_vert[mesh.h_next[h as usize] as usize],
                    mesh.h_next[h as usize],
                ),
                CornerSource::from_corner(mesh.h_vert[f_apex as usize], f_apex),
            ];
            let p = [
                mesh.position(lp[0].v),
                mesh.position(lp[1].v),
                mesh.position(lp[2].v),
                mesh.position(lp[3].v),
            ];
            let avg_n = [nf[0] + ng[0], nf[1] + ng[1], nf[2] + ng[2]];
            let mut convex = true;
            let mut square = 0.0f64;
            for i in 0..4 {
                let prev = p[(i + 3) % 4];
                let at = p[i];
                let next = p[(i + 1) % 4];
                let u = sub(next, at);
                let w = sub(prev, at);
                if dot(cross(u, w), avg_n) <= 0.0 {
                    convex = false;
                    break;
                }
                let ll = length(u) * length(w);
                let c = if ll > 0.0 { dot(u, w) / ll } else { -1.0 };
                if c < STRAIGHT_CORNER {
                    convex = false;
                    break;
                }
                square += c.abs();
            }
            if !convex {
                continue;
            }
            let planarity = quad_planarity(p);
            if planarity > max_planarity {
                continue;
            }
            cands.push(Cand {
                e,
                f,
                g,
                score: planarity + (1.0 - bend) + square * 0.25,
                lp,
            });
        }
    }

    cands.sort_by(|a, b| a.score.total_cmp(&b.score).then_with(|| a.e.cmp(&b.e)));
    let mut partners: BTreeMap<i32, Vec<usize>> = BTreeMap::new();
    for (ci, c) in cands.iter().enumerate() {
        partners.entry(c.f).or_default().push(ci);
        partners.entry(c.g).or_default().push(ci);
    }

    let mut used: HashSet<i32> = HashSet::new();
    let mut heap: BinaryHeap<QuadHeapEntry> = BinaryHeap::new();
    let push_tri = |t: i32,
                    partners: &BTreeMap<i32, Vec<usize>>,
                    cands: &[Cand],
                    used: &HashSet<i32>,
                    heap: &mut BinaryHeap<QuadHeapEntry>| {
        if let Some(list) = partners.get(&t) {
            let mut count = 0usize;
            let mut first_ci: Option<usize> = None;
            for &ci in list {
                let c = &cands[ci];
                if !used.contains(&c.f) && !used.contains(&c.g) {
                    if first_ci.is_none() {
                        first_ci = Some(ci);
                    }
                    count += 1;
                }
            }
            if let Some(ci) = first_ci {
                heap.push(QuadHeapEntry {
                    free_count: count,
                    score: cands[ci].score,
                    edge: cands[ci].e,
                    tri: t,
                });
            }
        }
    };
    for &t in partners.keys() {
        push_tri(t, &partners, &cands, &used, &mut heap);
    }

    let mut rewrites = Vec::new();
    let mut paired = 0usize;
    while let Some(entry) = heap.pop() {
        let t = entry.tri;
        if used.contains(&t) {
            continue;
        }
        let Some(list) = partners.get(&t) else {
            continue;
        };
        let mut count = 0usize;
        let mut best_ci: Option<usize> = None;
        for &ci in list {
            let c = &cands[ci];
            if !used.contains(&c.f) && !used.contains(&c.g) {
                if best_ci.is_none() {
                    best_ci = Some(ci);
                }
                count += 1;
            }
        }
        let Some(ci) = best_ci else {
            continue;
        };
        if count != entry.free_count || cands[ci].e != entry.edge {
            heap.push(QuadHeapEntry {
                free_count: count,
                score: cands[ci].score,
                edge: cands[ci].e,
                tri: t,
            });
            continue;
        }
        let best_f = cands[ci].f;
        let best_g = cands[ci].g;
        used.insert(best_f);
        used.insert(best_g);
        rewrites.push(FaceRewrite {
            face: best_f,
            loops: vec![cands[ci].lp.clone()],
        });
        rewrites.push(FaceRewrite {
            face: best_g,
            loops: Vec::new(),
        });
        paired += 1;
        let mut affected = Vec::new();
        if let Some(lf) = partners.get(&best_f) {
            affected.extend_from_slice(lf);
        }
        if let Some(lg) = partners.get(&best_g) {
            affected.extend_from_slice(lg);
        }
        for aci in affected {
            let ac = &cands[aci];
            if !used.contains(&ac.f) {
                push_tri(ac.f, &partners, &cands, &used, &mut heap);
            }
            if !used.contains(&ac.g) {
                push_tri(ac.g, &partners, &cands, &used, &mut heap);
            }
        }
    }
    if paired > 0 {
        rewrite_faces(mesh, &rewrites)?;
    }

    let kept_in: HashSet<i32> = faces.iter().copied().collect();
    let result_faces: Vec<i32> = mesh
        .faces()
        .into_iter()
        .filter(|f| kept_in.contains(f) || !before_faces.contains(f))
        .collect();
    let chosen: HashSet<i32> = result_faces.iter().copied().collect();
    let mut quads = 0usize;
    let mut triangles = 0usize;
    let mut quad_area = 0.0f64;
    let mut total_area = 0.0f64;
    let mut planarities: Vec<f64> = Vec::new();
    let mut valence: BTreeMap<i32, usize> = BTreeMap::new();
    let mut boundary: HashSet<i32> = HashSet::new();
    for &f in &result_faces {
        let halves = mesh.face_halves(f);
        let a = face_area(mesh, f);
        total_area += a;
        if halves.len() == 3 {
            triangles += 1;
        } else if halves.len() == 4 {
            quads += 1;
            quad_area += a;
            let p = [
                mesh.position(mesh.h_vert[halves[0] as usize]),
                mesh.position(mesh.h_vert[halves[1] as usize]),
                mesh.position(mesh.h_vert[halves[2] as usize]),
                mesh.position(mesh.h_vert[halves[3] as usize]),
            ];
            planarities.push(quad_planarity(p));
        }
        for &h in &halves {
            let v = mesh.h_vert[h as usize];
            *valence.entry(v).or_insert(0) += 1;
            if !chosen.contains(&mesh.h_face[(h ^ 1) as usize]) {
                boundary.insert(v);
                boundary.insert(mesh.h_vert[(h ^ 1) as usize]);
            }
        }
    }
    let mut interior = 0usize;
    let mut regular = 0usize;
    let mut high_valence = 0usize;
    for (v, k) in valence {
        if boundary.contains(&v) {
            continue;
        }
        interior += 1;
        if (3..=6).contains(&k) {
            regular += 1;
        }
        if k > 6 {
            high_valence += 1;
        }
    }
    planarities.sort_by(|a, b| a.total_cmp(b));
    let planarity_p99 = if planarities.is_empty() {
        0.0
    } else {
        let idx = ((planarities.len() as f64) * 0.99).floor() as usize;
        planarities[idx.min(planarities.len() - 1)]
    };

    Ok(CleanupQuadsReport {
        paired,
        quads,
        triangles,
        polygons: result_faces.len().saturating_sub(quads + triangles),
        quad_area_ratio: if total_area > 0.0 {
            quad_area / total_area
        } else {
            0.0
        },
        planarity_p99,
        regular_valence: if interior == 0 {
            1.0
        } else {
            (regular as f64) / (interior as f64)
        },
        high_valence,
    })
}

pub const MAX_REPAIR_SITES: usize = 32;

#[derive(Clone, Copy)]
pub struct RepairSite {
    pub at: Vec3,
    pub deviation: f64,
}

fn sort_and_cap_sites(mut events: Vec<RepairSite>) -> (usize, Vec<RepairSite>) {
    let changed = events.len();
    events.sort_by(|a, b| {
        b.deviation
            .total_cmp(&a.deviation)
            .then_with(|| a.at[0].total_cmp(&b.at[0]))
            .then_with(|| a.at[1].total_cmp(&b.at[1]))
            .then_with(|| a.at[2].total_cmp(&b.at[2]))
    });
    events.truncate(MAX_REPAIR_SITES);
    (changed, events)
}

fn loop_width(points: &[Vec3]) -> f64 {
    if points.is_empty() {
        return 0.0;
    }
    let mut longest = -1.0f64;
    let mut from = 0usize;
    for i in 0..points.len() {
        let d = sub(points[(i + 1) % points.len()], points[i]);
        let l = dot(d, d);
        if l > longest {
            longest = l;
            from = i;
        }
    }
    let a = points[from];
    let d = sub(points[(from + 1) % points.len()], a);
    let len2 = dot(d, d);
    let mut width = 0.0f64;
    for &p in points {
        let r = sub(p, a);
        let t = if len2 > 0.0 { dot(r, d) / len2 } else { 0.0 };
        let w = length(sub(r, [d[0] * t, d[1] * t, d[2] * t]));
        if w > width {
            width = w;
        }
    }
    width
}

fn sliver_faces(mesh: &EditMesh, faces: &[i32], width: f64) -> Vec<i32> {
    faces
        .iter()
        .copied()
        .filter(|&f| {
            if !mesh.is_face_alive(f) {
                return false;
            }
            let pts: Vec<Vec3> = mesh
                .face_vertices(f)
                .into_iter()
                .map(|v| mesh.position(v))
                .collect();
            loop_width(&pts) <= width
        })
        .collect()
}

#[derive(Clone, Copy)]
struct SliverPlane {
    n: Vec3,
    w: f64,
    area: f64,
}

fn planes_point(planes: &[SliverPlane], near: Vec3) -> Vec3 {
    const MU: f64 = 1e-9;
    let mut a = [MU, 0.0, 0.0, 0.0, MU, 0.0, 0.0, 0.0, MU];
    let mut b = [near[0] * MU, near[1] * MU, near[2] * MU];
    for pl in planes {
        for i in 0..3 {
            b[i] += pl.n[i] * pl.w;
            for j in 0..3 {
                a[i * 3 + j] += pl.n[i] * pl.n[j];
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
        let d = a[c * 3 + c];
        for r in (c + 1)..3 {
            let f = a[r * 3 + c] / d;
            for k in c..3 {
                a[r * 3 + k] -= f * a[c * 3 + k];
            }
            b[r] -= f * b[c];
        }
    }
    let mut x = [0.0; 3];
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
    merged: Vec<(i32, i32)>,
}

fn plan_sliver(
    mesh: &EditMesh,
    f: i32,
    max_move: f64,
    tolerance: f64,
    around: &HashMap<i32, BTreeSet<i32>>,
) -> Option<SliverPlan> {
    let own = mesh.face_vertices(f);
    let own_set: HashSet<i32> = own.iter().copied().collect();
    let mut patch_order: Vec<i32> = Vec::new();
    let mut patch_set: HashSet<i32> = HashSet::new();
    for &v in &own {
        if let Some(set) = around.get(&v) {
            for &g in set {
                if patch_set.insert(g) {
                    patch_order.push(g);
                }
            }
        }
    }
    let mut planes: BTreeMap<i32, SliverPlane> = BTreeMap::new();
    let mut plane_order: Vec<i32> = Vec::new();
    let mut corners: HashMap<i32, Vec<i32>> = HashMap::new();
    for &g in &patch_order {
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
            let n_pts = pts.len() as f64;
            for &p in &pts {
                w += dot(n, p) / n_pts;
            }
            planes.insert(
                g,
                SliverPlane {
                    n,
                    w,
                    area: length(normal) / 2.0,
                },
            );
            plane_order.push(g);
        }
        corners.insert(g, halves);
    }
    let mut parent: HashMap<i32, i32> = HashMap::new();
    let find = |parent: &HashMap<i32, i32>, v: i32| -> i32 {
        let mut r = v;
        while let Some(&p) = parent.get(&r) {
            r = p;
        }
        r
    };
    let mut position: BTreeMap<i32, Vec3> = BTreeMap::new();
    let at = |position: &BTreeMap<i32, Vec3>, v: i32| -> Vec3 {
        position.get(&v).copied().unwrap_or_else(|| mesh.position(v))
    };
    let loop_of = |parent: &HashMap<i32, i32>, g: i32| -> Vec<i32> {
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
        let uniq: HashSet<i32> = lp.iter().copied().collect();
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
        let mut constraints: Vec<SliverPlane> = Vec::new();
        for &g in &plane_order {
            let after = loop_of(&parent, g);
            if after.len() >= 3 && after.contains(&a) {
                constraints.push(planes[&g]);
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
    let mut edges: HashSet<(i32, i32)> = HashSet::new();
    for &g in &patch_order {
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
        let uniq: HashSet<i32> = vs.iter().copied().collect();
        if uniq.len() != vs.len() {
            return None;
        }
        let pl = planes[&g];
        let pts: Vec<Vec3> = vs.iter().map(|&v| at(&position, v)).collect();
        for &q in &pts {
            if (dot(pl.n, q) - pl.w).abs() > tolerance {
                return None;
            }
        }
        let area = dot(newell(&pts), pl.n) * 0.5;
        if area <= 0.0 || (area <= tolerance * tolerance && pl.area > tolerance * tolerance) {
            return None;
        }
        triangulate_loop(&pts)?;
        for i in 0..vs.len() {
            let x = vs[i];
            let y = vs[(i + 1) % vs.len()];
            if !edges.insert((x, y)) {
                return None;
            }
            let h = mesh.find_half(x, y);
            if h != NONE && !patch_set.contains(&mesh.h_face[h as usize]) {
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
    let mut removed = Vec::new();
    let mut merged = Vec::new();
    for v in own {
        let r = find(&parent, v);
        if r != v {
            removed.push(v);
            merged.push((v, r));
        }
    }
    Some(SliverPlan {
        loops,
        moved,
        removed,
        merged,
    })
}

pub struct SliverReport {
    pub found: usize,
    pub changed: usize,
    pub kept_count: usize,
    pub kept_faces: Vec<i32>,
    pub kept_at: Vec<Vec3>,
    pub sites: Vec<RepairSite>,
}

pub fn cleanup_slivers(
    mesh: &mut EditMesh,
    faces: &[i32],
    width: f64,
    tolerance: f64,
) -> Result<(usize, usize), KernelError> {
    let r = cleanup_slivers_report(mesh, faces, width, tolerance)?;
    Ok((r.changed, r.kept_count))
}

/// Short-edge sliver collapse with per-face width limits and exact face-origin tracking
/// (matching `packages/modeling/src/repair.ts::collapseSlivers`, used by boolean post-cleanup).
pub fn collapse_slivers_with_origin(
    mesh: &mut EditMesh,
    faces: &[i32],
    limit: impl Fn(i32) -> f64,
    tolerance: f64,
) -> Result<(usize, BTreeMap<i32, i32>), KernelError> {
    let mut origin: BTreeMap<i32, i32> = faces.iter().copied().map(|f| (f, f)).collect();
    let mut collapsed = 0usize;

    for _pass in 0..4 {
        let mut around: HashMap<i32, BTreeSet<i32>> = HashMap::new();
        for g in mesh.faces() {
            for v in mesh.face_vertices(g) {
                around.entry(v).or_default().insert(g);
            }
        }
        let mut candidates: Vec<(i32, f64)> = origin
            .iter()
            .filter(|&(&f, _)| mesh.is_face_alive(f))
            .map(|(&f, &orig)| {
                let pts: Vec<Vec3> = mesh
                    .face_vertices(f)
                    .into_iter()
                    .map(|v| mesh.position(v))
                    .collect();
                (f, loop_width(&pts), orig)
            })
            .filter(|&(_, w, orig)| w <= limit(orig))
            .map(|(f, w, _)| (f, w))
            .collect();
        candidates.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

        let mut changed = false;
        for (f, _) in candidates {
            let Some(&orig_f) = origin.get(&f) else {
                continue;
            };
            if !mesh.is_face_alive(f) {
                continue;
            }
            let max_move = 2.0 * limit(orig_f).max(tolerance);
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
            for rw in &rewrites {
                for v in mesh.face_vertices(rw.face) {
                    if let Some(s) = around.get_mut(&v) {
                        s.remove(&rw.face);
                    }
                }
            }
            for (&v, &p) in &plan.moved {
                mesh.set_position(v, p[0], p[1], p[2]);
            }
            let created = rewrite_faces(mesh, &rewrites)?;
            for list in &created {
                for &g in list {
                    for v in mesh.face_vertices(g) {
                        around.entry(v).or_default().insert(g);
                    }
                }
            }
            let from: Vec<Option<i32>> = rewrites
                .iter()
                .map(|rw| origin.get(&rw.face).copied())
                .collect();
            for rw in &rewrites {
                origin.remove(&rw.face);
            }
            for (i, list) in created.iter().enumerate() {
                if let Some(src) = from[i] {
                    for &g in list {
                        origin.insert(g, src);
                    }
                }
            }
            for &v in &plan.removed {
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
    Ok((collapsed, origin))
}

pub fn cleanup_slivers_report(
    mesh: &mut EditMesh,
    faces: &[i32],
    width: f64,
    tolerance: f64,
) -> Result<SliverReport, KernelError> {
    cleanup_slivers_report_with_budget(mesh, faces, width, tolerance, &OpBudget::default())
}

pub fn cleanup_slivers_report_with_budget(
    mesh: &mut EditMesh,
    faces: &[i32],
    width: f64,
    tolerance: f64,
    budget: &OpBudget<'_>,
) -> Result<SliverReport, KernelError> {
    budget.validate("cleanup.slivers")?;
    budget.check_cancel("cleanup.slivers")?;
    budget.check_faces("cleanup.slivers", mesh.face_count())?;
    if !tolerance.is_finite() || tolerance < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance must be finite and >= 0",
        ));
    }
    if !width.is_finite() || width <= 0.0 {
        return Err(KernelError::invalid_value(
            "width",
            "width is a finite length > 0",
        ));
    }
    let initial_slivers = sliver_faces(mesh, faces, width);
    let found = initial_slivers.len();
    if found == 0 {
        return Ok(SliverReport {
            found: 0,
            changed: 0,
            kept_count: 0,
            kept_faces: Vec::new(),
            kept_at: Vec::new(),
            sites: Vec::new(),
        });
    }

    // 1. Short-edge collapse (4 passes)
    let mut origin: BTreeMap<i32, i32> = faces.iter().copied().map(|f| (f, f)).collect();
    let mut merged: HashMap<i32, i32> = HashMap::new();
    let root_of = |merged: &HashMap<i32, i32>, v: i32| -> i32 {
        let mut r = v;
        while let Some(&p) = merged.get(&r) {
            r = p;
        }
        r
    };
    let mut input_pos: HashMap<i32, Vec3> = HashMap::new();
    let mut removed_slivers: Vec<Vec<i32>> = Vec::new();

    for _pass in 0..4 {
        budget.check_cancel("cleanup.slivers")?;
        let mut around: HashMap<i32, BTreeSet<i32>> = HashMap::new();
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
            .filter(|&(_, w)| w <= width)
            .collect();
        candidates.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

        let mut changed = false;
        let max_move = 2.0 * width.max(tolerance);
        for (f, _) in candidates {
            if !origin.contains_key(&f) || !mesh.is_face_alive(f) {
                continue;
            }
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
            for rw in &rewrites {
                for v in mesh.face_vertices(rw.face) {
                    if let Some(s) = around.get_mut(&v) {
                        s.remove(&rw.face);
                    }
                }
            }
            let own = mesh.face_vertices(f);
            for &v in plan.moved.keys().chain(plan.removed.iter()) {
                input_pos.entry(v).or_insert_with(|| mesh.position(v));
            }
            for (&v, &p) in &plan.moved {
                mesh.set_position(v, p[0], p[1], p[2]);
            }
            let created = rewrite_faces(mesh, &rewrites)?;
            for list in &created {
                for &g in list {
                    for v in mesh.face_vertices(g) {
                        around.entry(v).or_default().insert(g);
                    }
                }
            }
            let from: Vec<Option<i32>> = rewrites.iter().map(|rw| origin.get(&rw.face).copied()).collect();
            for rw in &rewrites {
                origin.remove(&rw.face);
            }
            for (i, list) in created.iter().enumerate() {
                if let Some(src) = from[i] {
                    for &g in list {
                        origin.insert(g, src);
                    }
                }
            }
            for &v in &plan.removed {
                mesh.remove_vertex(v);
                around.remove(&v);
            }
            for (v, into) in plan.merged {
                merged.insert(v, into);
            }
            removed_slivers.push(own);
            changed = true;
        }
        if !changed {
            break;
        }
    }

    let mut all_sites: Vec<RepairSite> = Vec::with_capacity(removed_slivers.len());
    for own in &removed_slivers {
        let mut best: Option<RepairSite> = None;
        for &v in own {
            let into = mesh.position(root_of(&merged, v));
            let orig = input_pos.get(&v).copied().unwrap_or(into);
            let deviation = length(sub(into, orig));
            if best.map_or(true, |b| deviation > b.deviation) {
                best = Some(RepairSite {
                    at: into,
                    deviation,
                });
            }
        }
        if let Some(s) = best {
            all_sites.push(s);
        }
    }

    // 2. Absorb needles
    let tracked_faces: Vec<i32> = origin.keys().copied().collect();
    let needle_cands = sliver_faces(mesh, &tracked_faces, width);
    for f in needle_cands {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let halves = mesh.face_halves(f);
        let lp: Vec<i32> = halves.iter().map(|&h| mesh.h_vert[h as usize]).collect();
        let mut long_i = 0usize;
        let mut longest = 0.0f64;
        for i in 0..lp.len() {
            let d = length(sub(
                mesh.position(lp[(i + 1) % lp.len()]),
                mesh.position(lp[i]),
            ));
            if d > longest {
                longest = d;
                long_i = i;
            }
        }
        let a = lp[long_i];
        let c = lp[(long_i + 1) % lp.len()];
        let pa = mesh.position(a);
        let axis = sub(mesh.position(c), pa);
        let mut apex: Vec<(i32, i32)> = Vec::new();
        let mut is_needle = longest > 0.0;
        let mut reach = 0.0f64;
        for k in 2..lp.len() {
            if !is_needle {
                break;
            }
            let v = lp[(long_i + k) % lp.len()];
            let pv = mesh.position(v);
            let t = dot(sub(pv, pa), axis) / (longest * longest);
            let off = length(sub(
                pv,
                [pa[0] + axis[0] * t, pa[1] + axis[1] * t, pa[2] + axis[2] * t],
            ));
            if t <= 0.0 || t >= 1.0 || off > width {
                is_needle = false;
            }
            reach = reach.max(off);
            apex.push((v, halves[(long_i + k) % lp.len()]));
        }
        if !is_needle {
            continue;
        }
        let across = mesh.h_face[(halves[long_i] ^ 1) as usize];
        let centroid = face_centroid(mesh, f);
        let on_boundary = halves
            .iter()
            .enumerate()
            .all(|(i, &h)| i == long_i || mesh.h_face[(h ^ 1) as usize] == NONE);
        let mut joins = across != NONE;
        if joins {
            let pts: Vec<Vec3> = mesh
                .face_vertices(across)
                .into_iter()
                .map(|v| mesh.position(v))
                .collect();
            let n = normalize(newell(&pts));
            let w = dot(n, pts[0]);
            joins = apex
                .iter()
                .all(|&(v, _)| (dot(n, mesh.position(v)) - w).abs() <= tolerance);
        }
        if !joins && across != NONE && !on_boundary {
            continue;
        }
        if !joins && across != NONE {
            let lone: Vec<i32> = apex
                .iter()
                .filter(|&&(_, corner)| {
                    let prev = mesh.h_prev[corner as usize];
                    mesh.h_face[(prev ^ 1) as usize] == NONE
                        && mesh.h_face[(corner ^ 1) as usize] == NONE
                })
                .map(|&(v, _)| v)
                .collect();
            rewrite_faces(
                mesh,
                &[FaceRewrite {
                    face: f,
                    loops: Vec::new(),
                }],
            )?;
            for v in lone {
                mesh.remove_vertex(v);
            }
            all_sites.push(RepairSite {
                at: centroid,
                deviation: reach,
            });
            continue;
        }
        let mut rewrites = vec![FaceRewrite {
            face: f,
            loops: Vec::new(),
        }];
        if across != NONE {
            let mut lp_across = Vec::new();
            for ah in mesh.face_halves(across) {
                let av = mesh.h_vert[ah as usize];
                lp_across.push(CornerSource::from_corner(av, ah));
                let nxt = mesh.h_vert[mesh.h_next[ah as usize] as usize];
                if av == c && nxt == a {
                    for &(v, corner) in &apex {
                        lp_across.push(CornerSource::from_corner(v, corner));
                    }
                }
            }
            rewrites.push(FaceRewrite {
                face: across,
                loops: vec![lp_across],
            });
        }
        rewrite_faces(mesh, &rewrites)?;
        all_sites.push(RepairSite {
            at: centroid,
            deviation: if across == NONE { reach } else { 0.0 },
        });
    }

    let kept_all = sliver_faces(mesh, &tracked_faces, width);
    let kept_count = kept_all.len();
    let kept_faces: Vec<i32> = kept_all.iter().copied().take(MAX_REPAIR_SITES).collect();
    let kept_at: Vec<Vec3> = kept_faces.iter().map(|&f| face_centroid(mesh, f)).collect();
    let (changed, sites) = sort_and_cap_sites(all_sites);

    Ok(SliverReport {
        found,
        changed,
        kept_count,
        kept_faces,
        kept_at,
        sites,
    })
}

pub struct ResolveTJunctionsReport {
    pub changed: usize,
    pub boundary_edges: usize,
    pub sites: Vec<RepairSite>,
}

fn distance_to_line(p: Vec3, a: Vec3, b: Vec3) -> f64 {
    let d = sub(b, a);
    let r = sub(p, a);
    let len2 = dot(d, d);
    let t = if len2 > 0.0 { dot(r, d) / len2 } else { 0.0 };
    length(sub(r, [d[0] * t, d[1] * t, d[2] * t]))
}

/// Insert boundary vertices that lie within `distance` onto boundary edges to resolve T-junctions.
pub fn resolve_t_junctions(mesh: &mut EditMesh, distance: f64) -> Result<usize, KernelError> {
    Ok(resolve_t_junctions_report(mesh, distance)?.changed)
}

pub fn resolve_t_junctions_report(
    mesh: &mut EditMesh,
    distance: f64,
) -> Result<ResolveTJunctionsReport, KernelError> {
    resolve_t_junctions_report_with_budget(mesh, distance, &OpBudget::default())
}

pub fn resolve_t_junctions_report_with_budget(
    mesh: &mut EditMesh,
    distance: f64,
    budget: &OpBudget<'_>,
) -> Result<ResolveTJunctionsReport, KernelError> {
    budget.validate("resolveTJunctions")?;
    budget.check_cancel("resolveTJunctions")?;
    budget.check_faces("resolveTJunctions", mesh.face_count())?;
    if !distance.is_finite() || distance <= 0.0 {
        return Err(KernelError::invalid_value(
            "distance",
            "distance is a finite length > 0",
        ));
    }
    let d2 = distance * distance;
    let mut events: Vec<RepairSite> = Vec::new();
    let mut host_of: HashMap<(i32, i32), (Vec3, Vec3)> = HashMap::new();
    let piece_key = |a: i32, b: i32| if a < b { (a, b) } else { (b, a) };

    for _pass in 0..8 {
        budget.check_cancel("resolveTJunctions")?;
        let open_edges: Vec<i32> = mesh
            .edges()
            .into_iter()
            .filter(|&e| mesh.is_boundary_edge(e))
            .collect();
        let mut boundary_verts = HashSet::new();
        for &e in &open_edges {
            let [a, b] = mesh.edge_vertices(e);
            boundary_verts.insert(a);
            boundary_verts.insert(b);
        }
        let mut bvs: Vec<i32> = boundary_verts.into_iter().collect();
        bvs.sort_by(|&x, &y| {
            mesh.position(x)[0]
                .total_cmp(&mesh.position(y)[0])
                .then_with(|| x.cmp(&y))
        });

        let mut inserts_by_face: BTreeMap<i32, Vec<(i32, i32, f64)>> = BTreeMap::new();
        for &e in &open_edges {
            let h = if mesh.h_face[(e * 2) as usize] == NONE {
                e * 2 + 1
            } else {
                e * 2
            };
            let f = mesh.h_face[h as usize];
            if f == NONE {
                continue;
            }
            let a = mesh.h_vert[h as usize];
            let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
            let pa = mesh.position(a);
            let pb = mesh.position(b);
            let ab = sub(pb, pa);
            let len2 = dot(ab, ab);
            if !(len2 > 1e-18) {
                continue;
            }
            let mut hits: Vec<(i32, f64)> = Vec::new();
            for &v in &bvs {
                if v == a || v == b {
                    continue;
                }
                let pv = mesh.position(v);
                let ap = sub(pv, pa);
                let t = dot(ap, ab) / len2;
                if t <= 1e-6 || t >= 1.0 - 1e-6 {
                    continue;
                }
                let q = [pa[0] + ab[0] * t, pa[1] + ab[1] * t, pa[2] + ab[2] * t];
                let off = sub(pv, q);
                if dot(off, off) <= d2 {
                    hits.push((v, t));
                }
            }
            if !hits.is_empty() {
                hits.sort_by(|x, y| x.1.total_cmp(&y.1).then_with(|| x.0.cmp(&y.0)));
                for (v, t) in hits {
                    inserts_by_face.entry(f).or_default().push((h, v, t));
                }
            }
        }
        if inserts_by_face.is_empty() {
            break;
        }

        let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
        let mut placed: HashMap<(i32, i32), (i32, i32, Vec<i32>)> = HashMap::new();
        let mut rewrites = Vec::with_capacity(inserts_by_face.len());
        let mut pass_inserted = 0usize;
        for (f, list) in inserts_by_face {
            let mut present: HashSet<i32> = mesh.face_vertices(f).into_iter().collect();
            let mut per_half: HashMap<i32, Vec<(i32, f64)>> = HashMap::new();
            for (h, v, t) in list {
                per_half.entry(h).or_default().push((v, t));
            }
            let mut lp = Vec::new();
            for h in mesh.face_halves(f) {
                let va = mesh.h_vert[h as usize];
                lp.push(CornerSource::from_corner(va, h));
                if let Some(extras) = per_half.get(&h) {
                    let next = mesh.h_next[h as usize];
                    let vb = mesh.h_vert[next as usize];
                    let key = piece_key(va, vb);
                    let host = host_of
                        .get(&key)
                        .copied()
                        .unwrap_or_else(|| (mesh.position(va), mesh.position(vb)));
                    for &(v, t) in extras {
                        if !present.insert(v) {
                            continue;
                        }
                        lp.push(CornerSource::from_interp(v, h, next, t));
                        parent.insert(v, (va, vb));
                        let at = mesh.position(v);
                        events.push(RepairSite {
                            at,
                            deviation: distance_to_line(at, host.0, host.1),
                        });
                        placed
                            .entry(key)
                            .or_insert_with(|| (va, vb, Vec::new()))
                            .2
                            .push(v);
                        pass_inserted += 1;
                    }
                }
            }
            rewrites.push(FaceRewrite {
                face: f,
                loops: vec![lp],
            });
        }
        if pass_inserted == 0 {
            break;
        }
        for (key, (va, vb, verts)) in placed {
            let host = host_of
                .get(&key)
                .copied()
                .unwrap_or_else(|| (mesh.position(va), mesh.position(vb)));
            let mut chain = Vec::with_capacity(verts.len() + 2);
            chain.push(va);
            chain.extend(verts);
            chain.push(vb);
            for w in chain.windows(2) {
                host_of.insert(piece_key(w[0], w[1]), host);
            }
        }
        rewrite_faces_with_parent(mesh, &rewrites, &parent)?;
    }

    let boundary_edges = mesh
        .edges()
        .into_iter()
        .filter(|&e| mesh.is_boundary_edge(e))
        .count();
    let (changed, sites) = sort_and_cap_sites(events);
    Ok(ResolveTJunctionsReport {
        changed,
        boundary_edges,
        sites,
    })
}
