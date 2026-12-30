//! Cutting, bridging, duplication, disconnection, loop-cut, shell, layer, knife, and hole operators.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use crate::error::KernelError;
use crate::mesh::geom::{add, cross, dot, face_normal, length, normalize, scale, sub, Vec3};
use crate::mesh::rewrite::{
    merge_flags, rewrite_faces, rewrite_faces_with_origin, rewrite_faces_with_parent, CornerSource,
    FaceRewrite,
};
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SHARP, NONE};
use crate::ops::boolean::{boolean_op, BooleanOp};
use crate::ops::primitives::{check_primitive_size, mark_role, Attribution};
use crate::ops::shapes::append_extrude_polygon;
use crate::ops::wave2::plane_offset;

pub fn duplicate_faces(
    mesh: &mut EditMesh,
    faces: &[i32],
    attr: Attribution,
) -> Result<Vec<i32>, KernelError> {
    if faces.is_empty() {
        return Err(KernelError::no_effect("duplicate", "no faces selected"));
    }
    let mut vert_copy = HashMap::new();
    let mut created = Vec::with_capacity(faces.len());
    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let halves = mesh.face_halves(f);
        let mut mapped = Vec::with_capacity(halves.len());
        for &h in &halves {
            let v = mesh.h_vert[h as usize];
            let copy = match vert_copy.entry(v) {
                std::collections::hash_map::Entry::Occupied(entry) => *entry.get(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    let [x, y, z] = mesh.position(v);
                    *entry.insert(mesh.add_vertex(x, y, z)?)
                }
            };
            mapped.push(copy);
        }
        let nf = add_face_with_source(mesh, &mapped, f)?;
        copy_face_corners(mesh, nf, &halves, false);
        mark_role(mesh, &[nf], attr.label, "copy");
        if attr.tag >= 0 {
            mesh.add_tag(nf, attr.tag);
        }
        created.push(nf);
    }
    Ok(created)
}

fn add_face_with_source(
    mesh: &mut EditMesh,
    vertices: &[i32],
    source: i32,
) -> Result<i32, KernelError> {
    let from = source as usize;
    let added = mesh.add_face(vertices, mesh.f_material[from])?;
    let to = added as usize;
    mesh.f_label[to] = mesh.f_label[from];
    mesh.f_role[to] = mesh.f_role[from];
    mesh.f_flags[to] = mesh.f_flags[from];
    let words = mesh.tag_words;
    mesh.f_tags
        .copy_within(from * words..(from + 1) * words, to * words);
    Ok(added)
}

fn copy_face_corners(mesh: &mut EditMesh, face: i32, source: &[i32], reversed: bool) {
    for (i, target) in mesh.face_halves(face).into_iter().enumerate() {
        let corner = source[i];
        for channel in CornerChannelKind::ALL {
            if let Some(value) = mesh.corner(channel, corner) {
                let mut data = [0.0; 4];
                data[..value.len()].copy_from_slice(value);
                mesh.set_corner(channel, target, &data[..channel.dim()]);
            }
        }
        let edge = target as usize >> 1;
        let old_edge = source[if reversed { (i + 1) % source.len() } else { i }] as usize >> 1;
        mesh.e_flags[edge] = merge_flags(mesh.e_flags[edge], mesh.e_flags[old_edge]);
    }
}

pub fn disconnect_faces(mesh: &mut EditMesh, faces: &[i32]) -> Result<usize, KernelError> {
    let selected: HashSet<i32> = faces
        .iter()
        .copied()
        .filter(|&f| mesh.is_face_alive(f))
        .collect();
    if selected.is_empty() {
        return Err(KernelError::no_effect("disconnect", "no faces selected"));
    }
    let mut outside_verts = HashSet::new();
    for f2 in mesh.faces() {
        if !selected.contains(&f2) {
            for v in mesh.face_vertices(f2) {
                outside_verts.insert(v);
            }
        }
    }
    let mut shared = HashMap::new();
    let mut origin = HashMap::new();
    for &f in faces {
        if !selected.contains(&f) {
            continue;
        }
        for v in mesh.face_vertices(f) {
            if shared.contains_key(&v) || !outside_verts.contains(&v) {
                continue;
            }
            let p = mesh.position(v);
            let copy = mesh.add_vertex(p[0], p[1], p[2])?;
            shared.insert(v, copy);
            origin.insert(copy, v);
        }
    }
    if shared.is_empty() {
        return Err(KernelError::no_effect(
            "disconnect",
            "selected faces share no vertices with outside faces",
        ));
    }
    let mut rewrites = Vec::new();
    let mut emitted = HashSet::new();
    for &f in faces {
        if !selected.contains(&f) || !emitted.insert(f) {
            continue;
        }
        let halves = mesh.face_halves(f);
        let lp: Vec<CornerSource> = halves
            .iter()
            .map(|&h| {
                let v = mesh.h_vert[h as usize];
                CornerSource::from_corner(shared.get(&v).copied().unwrap_or(v), h)
            })
            .collect();
        rewrites.push(FaceRewrite {
            face: f,
            loops: vec![lp],
        });
    }
    rewrite_faces_with_origin(mesh, &rewrites, &origin)?;
    Ok(shared.len())
}

pub struct BridgeReport {
    pub sides: usize,
    pub before_count: usize,
    pub target_count: usize,
    pub inserted: usize,
}

fn trace_selected_boundary_loops(
    mesh: &EditMesh,
    edges: &[i32],
) -> Result<Vec<Vec<i32>>, KernelError> {
    if edges.is_empty() {
        return Err(KernelError::selection_empty("edges", "no edges selected"));
    }
    let mut next_of: HashMap<i32, i32> = HashMap::new();
    let mut seen_edges = HashSet::new();
    for &e in edges {
        if !seen_edges.insert(e) {
            continue;
        }
        if !mesh.is_edge_alive(e) || !mesh.is_boundary_edge(e) {
            return Err(KernelError::precondition(
                "edges",
                "the selection contains only boundary edges",
            ));
        }
        let free_h = if mesh.h_face[(e * 2) as usize] == NONE {
            e * 2
        } else {
            e * 2 + 1
        };
        let u = mesh.h_vert[free_h as usize];
        let v = mesh.h_vert[(free_h ^ 1) as usize];
        if next_of.insert(u, v).is_some() {
            return Err(KernelError::precondition(
                "edges",
                "the selected boundary edges form disjoint simple loops",
            ));
        }
    }
    let mut visited: HashSet<i32> = HashSet::new();
    let mut starts: Vec<i32> = next_of.keys().copied().collect();
    starts.sort_unstable();
    let mut loops = Vec::new();
    for start in starts {
        if visited.contains(&start) {
            continue;
        }
        let mut lp = Vec::new();
        let mut cur = start;
        loop {
            if !visited.insert(cur) {
                if cur == start {
                    break;
                }
                return Err(KernelError::precondition(
                    "edges",
                    "the selected boundary edges form closed loops",
                ));
            }
            lp.push(cur);
            let Some(&nxt) = next_of.get(&cur) else {
                return Err(KernelError::precondition(
                    "edges",
                    "the selected boundary edges form closed loops",
                ));
            };
            cur = nxt;
            if cur == start {
                break;
            }
        }
        if lp.len() < 3 {
            return Err(KernelError::precondition(
                "edges",
                "the selected boundary edges form closed loops",
            ));
        }
        loops.push(lp);
    }
    Ok(loops)
}

fn split_longest_edges(
    mesh: &mut EditMesh,
    lp: &[i32],
    target: usize,
) -> Result<Vec<i32>, KernelError> {
    let n = lp.len();
    let lengths: Vec<f64> = (0..n)
        .map(|i| length(sub(mesh.position(lp[(i + 1) % n]), mesh.position(lp[i]))))
        .collect();
    let total: f64 = lengths.iter().sum();
    let mut pieces = Vec::with_capacity(n);
    let mut walked = 0.0f64;
    let mut placed = 0usize;
    for i in 0..n {
        walked += lengths[i];
        let remaining = n - 1 - i;
        let end = if i == n - 1 {
            target
        } else {
            let ideal = if total > 0.0 {
                ((target as f64) * walked / total).round() as usize
            } else {
                i + 1
            };
            (target - remaining).min((placed + 1).max(ideal))
        };
        pieces.push(end - placed);
        placed = end;
    }

    let mut out = Vec::with_capacity(target);
    for i in 0..n {
        let u = lp[i];
        let w = lp[(i + 1) % n];
        out.push(u);
        let k = pieces[i];
        let mut from = u;
        for j in 1..k {
            let h = mesh.find_half(w, from);
            if h == NONE {
                return Err(KernelError::precondition(
                    "edges",
                    "boundary edge half not found",
                ));
            }
            let face = mesh.h_face[h as usize];
            let t = 1.0 / ((k - j + 1) as f64);
            let pf = mesh.position(from);
            let pw = mesh.position(w);
            let p = add(pf, scale(sub(pw, pf), t));
            let v = mesh.add_vertex(p[0], p[1], p[2])?;
            let mut corners = Vec::new();
            for g in mesh.face_halves(face) {
                corners.push(CornerSource::from_corner(mesh.h_vert[g as usize], g));
                if g == h {
                    corners.push(CornerSource::from_interp(
                        v,
                        h,
                        mesh.h_next[h as usize],
                        1.0 - t,
                    ));
                }
            }
            let mut parent = HashMap::new();
            parent.insert(v, (w, from));
            rewrite_faces_with_parent(
                mesh,
                &[FaceRewrite {
                    face,
                    loops: vec![corners],
                }],
                &parent,
            )?;
            out.push(v);
            from = v;
        }
    }
    Ok(out)
}

/// Bridge two boundary edge loops with `segments` quad strips (even-splitting the shorter loop if needed).
pub fn bridge_edges_report(
    mesh: &mut EditMesh,
    edges: &[i32],
    segments: usize,
    material: Option<i32>,
    attr: Attribution,
    loop_count_out: &mut i32,
) -> Result<BridgeReport, KernelError> {
    if segments < 1 {
        return Err(KernelError::invalid_value(
            "segments",
            "segments must be >= 1",
        ));
    }
    let loops = trace_selected_boundary_loops(mesh, edges)?;
    *loop_count_out = loops.len() as i32;
    if loops.len() != 2 {
        return Err(KernelError::precondition(
            "loops",
            "the selection forms exactly two boundary loops",
        ));
    }
    let mut a = loops[0].clone();
    let mut b = loops[1].clone();
    let mut before_count = 0usize;
    let mut target_count = 0usize;
    let mut inserted = 0usize;
    if a.len() != b.len() {
        let target = a.len().max(b.len());
        if a.len() < b.len() {
            before_count = a.len();
            a = split_longest_edges(mesh, &a, target)?;
        } else {
            before_count = b.len();
            b = split_longest_edges(mesh, &b, target)?;
        }
        target_count = target;
        inserted = target - before_count;
    }

    let n = a.len();
    let mut best = 0usize;
    let mut best_cost = f64::INFINITY;
    for k in 0..n {
        let mut cost = 0.0f64;
        for i in 0..n {
            let d = sub(mesh.position(a[i]), mesh.position(b[(k + n - i) % n]));
            cost += d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
        }
        if cost < best_cost - 1e-12 {
            best = k;
            best_cost = cost;
        }
    }
    let partner = |i: usize| -> i32 { b[(best + 2 * n - i) % n] };
    let mut columns = Vec::with_capacity(n);
    let mut mat_set = HashSet::new();
    for i in 0..n {
        let ha = mesh.find_half(a[(i + 1) % n], a[i]);
        let hb = mesh.find_half(partner(i), partner(i + 1));
        let fa = if ha != NONE { mesh.h_face[ha as usize] } else { NONE };
        let fb = if hb != NONE { mesh.h_face[hb as usize] } else { NONE };
        if fa != NONE {
            mat_set.insert(mesh.f_material[fa as usize]);
        }
        if fb != NONE {
            mat_set.insert(mesh.f_material[fb as usize]);
        }
        columns.push((fa, fb));
    }
    let mat = match material {
        Some(m) => m,
        None => {
            if mat_set.len() > 1 {
                return Err(KernelError::invalid_value(
                    "material",
                    "the strip material is unambiguous",
                ));
            }
            mat_set.into_iter().next().unwrap_or(0)
        }
    };

    let mut rings: Vec<Vec<i32>> = Vec::with_capacity(segments + 1);
    rings.push(a.clone());
    for r in 1..segments {
        let t = (r as f64) / (segments as f64);
        let mut row = Vec::with_capacity(n);
        for i in 0..n {
            let p = mesh.position(a[i]);
            let q = add(p, scale(sub(mesh.position(partner(i)), p), t));
            row.push(mesh.add_vertex(q[0], q[1], q[2])?);
        }
        rings.push(row);
    }
    rings.push((0..n).map(partner).collect());

    let mut strip = Vec::with_capacity(segments * n);
    let tw = mesh.tag_words;
    for r in 0..segments {
        let lower = &rings[r];
        let upper = &rings[r + 1];
        for i in 0..n {
            let k = (i + 1) % n;
            let f = mesh.add_face(&[lower[i], lower[k], upper[k], upper[i]], mat)?;
            let (fa, fb) = columns[i];
            if fa != NONE && fb != NONE && tw > 0 {
                for w in 0..tw {
                    mesh.f_tags[(f as usize) * tw + w] =
                        mesh.f_tags[(fa as usize) * tw + w] & mesh.f_tags[(fb as usize) * tw + w];
                }
            }
            if attr.tag >= 0 {
                mesh.add_tag(f, attr.tag);
            }
            strip.push(f);
        }
    }
    mark_role(mesh, &strip, attr.label, "side");
    Ok(BridgeReport {
        sides: strip.len(),
        before_count,
        target_count,
        inserted,
    })
}

/// Bridge boundary edge chains with `segments` quad strips.
pub fn bridge_edges(
    mesh: &mut EditMesh,
    edges: &[i32],
    segments: usize,
    attr: Attribution,
) -> Result<usize, KernelError> {
    let mut loop_count = 0;
    let mat = if attr.material < 0 {
        None
    } else {
        Some(attr.material)
    };
    Ok(bridge_edges_report(mesh, edges, segments, mat, attr, &mut loop_count)?.sides)
}

/// Walk both directions through opposite edges of even-sided faces.
pub(crate) fn walk_edge_ring(
    mesh: &EditMesh,
    seed: i32,
    mut cross_face: impl FnMut(i32, i32, i32),
) -> BTreeSet<i32> {
    let mut edges = BTreeSet::from([seed]);
    let mut visited_faces = HashSet::new();
    for start in [seed * 2, seed * 2 + 1] {
        let mut h = start;
        loop {
            let face = mesh.h_face[h as usize];
            if face == NONE {
                break;
            }
            let len = mesh.f_len[face as usize];
            if len % 2 != 0 || !visited_faces.insert(face) {
                break;
            }
            let mut opposite = h;
            for _ in 0..len / 2 {
                opposite = mesh.h_next[opposite as usize];
            }
            cross_face(face, h, opposite);
            if !edges.insert(opposite >> 1) {
                break;
            }
            h = opposite ^ 1;
        }
    }
    edges
}

pub struct LoopCutReport {
    pub rings: usize,
    pub crossed: usize,
    pub rewritten: usize,
}

/// Return the number of faces written by a loop cut.
pub fn loop_cut(mesh: &mut EditMesh, seeds: &[i32], cuts: usize) -> Result<usize, KernelError> {
    Ok(loop_cut_report(mesh, seeds, cuts, &mut 0)?.rewritten)
}

/// Split edge rings through seed edges with `cuts` parallel edge loops.
pub fn loop_cut_report(
    mesh: &mut EditMesh,
    seeds: &[i32],
    cuts: usize,
    diagnostic: &mut u32,
) -> Result<LoopCutReport, KernelError> {
    if cuts < 1 {
        return Err(KernelError::invalid_value("cuts", "must be >= 1"));
    }
    let mut ring_edges = BTreeSet::new();
    let mut crossings = BTreeMap::new();
    let mut rings = 0;
    for &seed in seeds {
        if !mesh.is_edge_alive(seed) || ring_edges.contains(&seed) {
            continue;
        }
        let mut conflict = None;
        let edges = walk_edge_ring(mesh, seed, |face, entry, exit| {
            if crossings.insert(face, (entry, exit)).is_some() && conflict.is_none() {
                conflict = Some(face);
            }
        });
        if let Some(face) = conflict {
            *diagnostic = face as u32;
            return Err(KernelError::precondition(
                "loopCut",
                "each face is crossed by at most one cut ring",
            ));
        }
        rings += 1;
        ring_edges.extend(edges);
    }
    if crossings.is_empty() {
        *diagnostic = rings as u32;
        return Err(KernelError::no_effect(
            "loopCut",
            "a cut ring crosses at least one face",
        ));
    }
    check_primitive_size(mesh, ring_edges.len() as u128 * cuts as u128)?;

    let mut split_edges = HashMap::new();
    let mut split_intent = Vec::new();
    let mut touched = BTreeSet::new();
    for e in ring_edges {
        let [a, b] = mesh.edge_vertices(e);
        let pa = mesh.position(a);
        let delta = sub(mesh.position(b), pa);
        let mut vertices = Vec::with_capacity(cuts);
        for k in 1..=cuts {
            let [x, y, z] = add(pa, scale(delta, k as f64 / (cuts + 1) as f64));
            vertices.push(mesh.add_vertex(x, y, z)?);
        }
        let flags = mesh.e_flags[e as usize];
        if flags != 0 {
            let path = std::iter::once(a)
                .chain(vertices.iter().copied())
                .chain(std::iter::once(b));
            split_intent.extend(path.clone().zip(path.skip(1)).map(|(u, v)| (u, v, flags)));
        }
        split_edges.insert(e, vertices);
        for h in [e * 2, e * 2 + 1] {
            let f = mesh.h_face[h as usize];
            if f != NONE {
                touched.insert(f);
            }
        }
    }

    // Every incident face gets the same vertices on the split edge. Only crossed faces
    // also gain a chord; a ring ending at a triangle or n-gon must not leave a T-junction.
    let mut rewrites = Vec::with_capacity(touched.len());
    for face in touched
        .into_iter()
        .filter(|face| !crossings.contains_key(face))
        .chain(crossings.keys().copied())
    {
        let crossing = crossings.get(&face).copied();
        let mut perimeter = Vec::new();
        let mut entry_start = 0;
        let mut exit_start = 0;
        for h in mesh.face_halves(face) {
            perimeter.push(CornerSource::from_corner(mesh.h_vert[h as usize], h));
            if let Some((entry, exit)) = crossing {
                if h == entry {
                    entry_start = perimeter.len();
                } else if h == exit {
                    exit_start = perimeter.len();
                }
            }
            if let Some(vertices) = split_edges.get(&(h >> 1)) {
                for k in 0..vertices.len() {
                    let v = vertices[if h & 1 == 0 {
                        k
                    } else {
                        vertices.len() - 1 - k
                    }];
                    let t = if h & 1 == 0 {
                        (k + 1) as f64 / (cuts + 1) as f64
                    } else {
                        1.0 - (cuts - k) as f64 / (cuts + 1) as f64
                    };
                    perimeter.push(CornerSource::from_interp(v, h, mesh.h_next[h as usize], t));
                }
            }
        }

        let loops = if crossing.is_some() {
            let mut strips = Vec::with_capacity(cuts + 1);
            let at = |i: usize| perimeter[i % perimeter.len()].clone();
            let span = |start: usize, end: usize| {
                let distance = (end + perimeter.len() - start) % perimeter.len();
                (start..=start + distance).map(at).collect()
            };
            strips.push(span(exit_start + cuts - 1, entry_start));
            for k in 0..cuts - 1 {
                let a = entry_start + k;
                let b = exit_start + cuts - 1 - k;
                strips.push(vec![at(a), at(a + 1), at(b - 1), at(b)]);
            }
            strips.push(span(entry_start + cuts - 1, exit_start));
            strips
        } else {
            vec![perimeter]
        };
        rewrites.push(FaceRewrite { face, loops });
    }
    let created = rewrite_faces(mesh, &rewrites)?;
    for (a, b, flags) in split_intent {
        let h = mesh.find_half(a, b);
        if h != NONE {
            let lane = &mut mesh.e_flags[(h >> 1) as usize];
            *lane = merge_flags(*lane, flags);
        }
    }
    Ok(LoopCutReport {
        rings,
        crossed: crossings.len(),
        rewritten: created.into_iter().map(|v| v.len()).sum(),
    })
}

pub struct PlaneCutReport {
    pub split_edges: usize,
    pub split_faces: usize,
    pub removed: usize,
    pub caps: usize,
    pub nonplanar_caps: usize,
}

#[inline]
fn dist_sign(d: f64) -> i8 {
    if d > 0.0 {
        1
    } else if d < 0.0 {
        -1
    } else {
        0
    }
}

/// Slice mesh across plane `(point, normal)` supporting concave multi-crossing faces;
/// when `positive_only` is true, removes the negative half and optionally caps openings.
#[allow(clippy::too_many_arguments)]
pub fn plane_cut_report(
    mesh: &mut EditMesh,
    point: Vec3,
    normal: Vec3,
    positive_only: bool,
    fill_holes_cap: bool,
    tolerance: f64,
    material: Option<i32>,
    attr: Attribution,
) -> Result<PlaneCutReport, KernelError> {
    if !point.iter().chain(normal.iter()).all(|c| c.is_finite()) {
        return Err(KernelError::invalid_value(
            "plane",
            "plane point and normal must be finite",
        ));
    }
    if length(normal) == 0.0 {
        return Err(KernelError::invalid_value(
            "normal",
            "normal is non-zero",
        ));
    }
    let n = normalize(normal);
    let mut distance: HashMap<i32, f64> = HashMap::new();
    for v in mesh.vertices() {
        let d = dot(sub(mesh.position(v), point), n);
        distance.insert(v, if d.abs() <= tolerance { 0.0 } else { d });
    }

    let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
    let mut edge_split: HashMap<i32, (i32, f64)> = HashMap::new();
    for e in mesh.edges() {
        let [a, b] = mesh.edge_vertices(e);
        let da = distance[&a];
        let db = distance[&b];
        if da * db >= 0.0 {
            continue;
        }
        let t = da / (da - db);
        let pa = mesh.position(a);
        let pb = mesh.position(b);
        let pm = add(pa, scale(sub(pb, pa), t));
        let nv = mesh.add_vertex(pm[0], pm[1], pm[2])?;
        parent.insert(nv, (a, b));
        distance.insert(nv, 0.0);
        edge_split.insert(e, (nv, t));
    }

    let mut rewrites = Vec::new();
    let mut split_faces = 0usize;
    for f in mesh.faces() {
        let halves = mesh.face_halves(f);
        let mut loop_cs: Vec<CornerSource> = Vec::with_capacity(halves.len() + 2);
        for &h in &halves {
            loop_cs.push(CornerSource::from_corner(mesh.h_vert[h as usize], h));
            let e = h >> 1;
            if let Some(&(v_mid, t_fwd)) = edge_split.get(&e) {
                let forward = (h & 1) == 0;
                let t = if forward { t_fwd } else { 1.0 - t_fwd };
                loop_cs.push(CornerSource::from_interp(
                    v_mid,
                    h,
                    mesh.h_next[h as usize],
                    t,
                ));
            }
        }
        let signs: Vec<i8> = loop_cs.iter().map(|c| dist_sign(distance[&c.v])).collect();
        let has_pos = signs.contains(&1);
        let has_neg = signs.contains(&-1);
        if !(has_pos && has_neg) {
            if loop_cs.len() != halves.len() {
                rewrites.push(FaceRewrite {
                    face: f,
                    loops: vec![loop_cs],
                });
            }
            continue;
        }
        let m = loop_cs.len();
        let crossing = |i: usize| -> bool {
            let mut before = 0i8;
            let mut after = 0i8;
            for k in 1..m {
                if before == 0 {
                    before = signs[(i + m - k) % m];
                }
                if after == 0 {
                    after = signs[(i + k) % m];
                }
                if before != 0 && after != 0 {
                    break;
                }
            }
            before != after
        };
        let direction = cross(n, face_normal(mesh, f));
        let mut ons: Vec<(usize, f64)> = loop_cs
            .iter()
            .enumerate()
            .filter(|&(i, _)| signs[i] == 0 && crossing(i))
            .map(|(i, c)| (i, dot(mesh.position(c.v), direction)))
            .collect();
        ons.sort_by(|a, b| a.1.total_cmp(&b.1));

        let mut pieces: Vec<Vec<usize>> = vec![(0..m).collect()];
        let mut k = 0usize;
        while k + 1 < ons.len() {
            let p = ons[k].0;
            let q = ons[k + 1].0;
            k += 2;
            let mut next_pieces = Vec::with_capacity(pieces.len() + 1);
            for piece in pieces {
                let ip = piece.iter().position(|&x| x == p);
                let iq = piece.iter().position(|&x| x == q);
                let plen = piece.len();
                match (ip, iq) {
                    (Some(ip), Some(iq))
                        if (ip + plen - iq) % plen != 1 && (iq + plen - ip) % plen != 1 =>
                    {
                        let mut first = Vec::new();
                        let mut idx = ip;
                        loop {
                            first.push(piece[idx]);
                            if idx == iq {
                                break;
                            }
                            idx = (idx + 1) % plen;
                        }
                        let mut second = Vec::new();
                        let mut idx = iq;
                        loop {
                            second.push(piece[idx]);
                            if idx == ip {
                                break;
                            }
                            idx = (idx + 1) % plen;
                        }
                        next_pieces.push(first);
                        next_pieces.push(second);
                    }
                    _ => next_pieces.push(piece),
                }
            }
            pieces = next_pieces;
        }
        if pieces.len() > 1 {
            split_faces += 1;
        }
        rewrites.push(FaceRewrite {
            face: f,
            loops: pieces
                .into_iter()
                .map(|piece| piece.into_iter().map(|i| loop_cs[i].clone()).collect())
                .collect(),
        });
    }

    rewrite_faces_with_parent(mesh, &rewrites, &parent)?;
    let split_edges = edge_split.len();

    if !positive_only {
        if split_faces == 0 {
            return Err(KernelError::no_effect(
                "bisect",
                "the plane crosses at least one face",
            ));
        }
        return Ok(PlaneCutReport {
            split_edges,
            split_faces,
            removed: 0,
            caps: 0,
            nonplanar_caps: 0,
        });
    }

    let doomed: Vec<i32> = mesh
        .faces()
        .into_iter()
        .filter(|&f| {
            let mut has_neg = false;
            let mut has_pos = false;
            for v in mesh.face_vertices(f) {
                let s = dist_sign(distance.get(&v).copied().unwrap_or(0.0));
                if s < 0 {
                    has_neg = true;
                } else if s > 0 {
                    has_pos = true;
                }
            }
            has_neg && !has_pos
        })
        .collect();
    if doomed.is_empty() {
        return Err(KernelError::no_effect(
            "planeCut",
            "the plane cuts away at least one face",
        ));
    }
    let removed = doomed.len();
    crate::ops::wave2::delete_faces(mesh, &doomed)?;

    for v in mesh.vertices() {
        if dist_sign(distance.get(&v).copied().unwrap_or(0.0)) < 0 {
            return Err(KernelError::degenerate(
                "vertex",
                "no vertex remains on the removed side",
            ));
        }
    }

    let mut caps = 0usize;
    let mut nonplanar_caps = 0usize;
    if fill_holes_cap {
        let open: Vec<i32> = mesh
            .edges()
            .into_iter()
            .filter(|&e| {
                mesh.is_boundary_edge(e)
                    && mesh
                        .edge_vertices(e)
                        .iter()
                        .all(|v| distance.get(v).copied().unwrap_or(1.0) == 0.0)
            })
            .collect();
        if !open.is_empty() {
            let loops = trace_selected_boundary_loops(mesh, &open)?;
            let filled = crate::ops::assembly::fill_boundary_loops(
                mesh, &loops, material, tolerance, attr,
            )?;
            caps = filled.caps;
            nonplanar_caps = filled.nonplanar;
        }
    }

    Ok(PlaneCutReport {
        split_edges,
        split_faces,
        removed,
        caps,
        nonplanar_caps,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaneCutKeep {
    Both,
    Positive,
    Negative,
}

/// Slice mesh across plane `(point, normal)` retaining both halves, only the positive half,
/// or only the negative half, optionally capping openings with `material`.
#[allow(clippy::too_many_arguments)]
pub fn plane_cut_with_keep(
    mesh: &mut EditMesh,
    point: Vec3,
    normal: Vec3,
    keep: PlaneCutKeep,
    fill_holes_cap: bool,
    tolerance: f64,
    material: Option<i32>,
    attr: Attribution,
) -> Result<PlaneCutReport, KernelError> {
    let (n, positive_only) = match keep {
        PlaneCutKeep::Both => (normal, false),
        PlaneCutKeep::Positive => (normal, true),
        PlaneCutKeep::Negative => ([-normal[0], -normal[1], -normal[2]], true),
    };
    plane_cut_report(
        mesh,
        point,
        n,
        positive_only,
        fill_holes_cap,
        tolerance,
        material,
        attr,
    )
}

/// Slice mesh across plane `(point, normal)`, inserting cut edges on the plane;
/// when `positive_only` is true, removes the negative half and optionally caps the cut loops.
pub fn slice_or_plane_cut(
    mesh: &mut EditMesh,
    point: Vec3,
    normal: Vec3,
    positive_only: bool,
    fill_holes_cap: bool,
    tolerance: f64,
    attr: Attribution,
) -> Result<usize, KernelError> {
    let mat = if attr.material < 0 {
        None
    } else {
        Some(attr.material)
    };
    let report = plane_cut_report(
        mesh,
        point,
        normal,
        positive_only,
        fill_holes_cap,
        tolerance,
        mat,
        attr,
    )?;
    Ok(if positive_only {
        report.removed + report.caps
    } else {
        report.split_faces
    })
}

/// Shell selected faces along their vertex normals by `thickness`, creating inner/outer wall + rim.
pub fn shell_faces(
    mesh: &mut EditMesh,
    faces: &[i32],
    thickness: f64,
    direction: i8, // -1 = in, +1 = out, 0 = both
    attr: Attribution,
) -> Result<usize, KernelError> {
    if !thickness.is_finite() || thickness <= 0.0 {
        return Err(KernelError::invalid_value("thickness", "must be > 0"));
    }
    let selected: HashSet<i32> = faces
        .iter()
        .copied()
        .filter(|&f| mesh.is_face_alive(f))
        .collect();
    if selected.is_empty() {
        return Err(KernelError::no_effect("shell", "no faces selected"));
    }

    let mut ordered: Vec<i32> = selected.iter().copied().collect();
    ordered.sort_unstable();
    let mut v_normals: BTreeMap<i32, Vec<Vec3>> = BTreeMap::new();
    for &f in &ordered {
        let normal = face_normal(mesh, f);
        for v in mesh.face_vertices(f) {
            v_normals.entry(v).or_default().push(normal);
        }
    }

    let (d_out, d_in) = match direction {
        1 => (thickness, 0.0),
        0 => (thickness * 0.5, -thickness * 0.5),
        _ => (0.0, -thickness),
    };

    let mut inner_vert: HashMap<i32, i32> = HashMap::new();
    for (&v, ns) in &v_normals {
        let p = mesh.position(v);
        let off_in = plane_offset(ns, d_in);
        let p_in = add(p, off_in);
        let iv = mesh.add_vertex(p_in[0], p_in[1], p_in[2])?;
        inner_vert.insert(v, iv);
        if d_out != 0.0 {
            let off_out = plane_offset(ns, d_out);
            let p_out = add(p, off_out);
            mesh.set_position(v, p_out[0], p_out[1], p_out[2]);
        }
    }

    let mut inner_faces = Vec::with_capacity(ordered.len());
    let mut rim_faces = Vec::new();
    for &f in &ordered {
        let halves = mesh.face_halves(f);
        let mut reversed = halves.clone();
        reversed[1..].reverse();
        let inner: Vec<_> = reversed
            .iter()
            .map(|&h| inner_vert[&mesh.h_vert[h as usize]])
            .collect();
        let g = add_face_with_source(mesh, &inner, f)?;
        copy_face_corners(mesh, g, &reversed, true);
        inner_faces.push(g);
    }
    for &f in &ordered {
        for h in mesh.face_halves(f) {
            if selected.contains(&mesh.h_face[(h ^ 1) as usize]) {
                continue;
            }
            let a = mesh.h_vert[h as usize];
            let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
            let (ai, bi) = (inner_vert[&a], inner_vert[&b]);
            let rim = add_face_with_source(mesh, &[b, a, ai, bi], f)?;
            mesh.f_label[rim as usize] = 0;
            mesh.f_role[rim as usize] = 0;
            rim_faces.push(rim);
            for (from, to) in [(a, b), (ai, bi)] {
                let edge = mesh.find_half(from, to) as usize >> 1;
                mesh.e_flags[edge] = merge_flags(mesh.e_flags[edge], EDGE_SHARP);
            }
        }
    }
    mark_role(mesh, &inner_faces, attr.label, "inner");
    mark_role(mesh, &rim_faces, attr.label, "rim");
    Ok(inner_faces.len() + rim_faces.len())
}

/// Cut circular cylindrical holes into a planar face along `-face_normal` using boolean difference.
pub fn hole_cut(
    mesh: &mut EditMesh,
    face: i32,
    centers: &[[f64; 2]],
    diameter: f64,
    depth: f64,
    segments: u32,
    attr: Attribution,
    tolerance: f64,
) -> Result<usize, KernelError> {
    if !mesh.is_face_alive(face) {
        return Err(KernelError::invalid_value("face", "target face not alive"));
    }
    if !diameter.is_finite() || diameter <= 0.0 || !depth.is_finite() || depth <= 0.0 {
        return Err(KernelError::invalid_value(
            "hole",
            "diameter and depth must be > 0",
        ));
    }
    if segments < 3 {
        return Err(KernelError::invalid_value("segments", "must be >= 3"));
    }
    if centers.is_empty() || centers.iter().flatten().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(
            "centers",
            "expected finite hole centers",
        ));
    }

    let normal = face_normal(mesh, face);
    let f_verts = mesh.face_vertices(face);
    let p0 = mesh.position(f_verts[0]);
    if length(normal) == 0.0
        || f_verts
            .iter()
            .any(|&v| dot(sub(mesh.position(v), p0), normal).abs() > tolerance * 10.0)
    {
        return Err(KernelError::precondition(
            "face",
            "the hole target must be planar",
        ));
    }
    let mut axis = 0;
    for i in 1..3 {
        if normal[i].abs() > normal[axis].abs() {
            axis = i;
        }
    }
    let mut reference = [0.0; 3];
    reference[(axis + 1) % 3] = 1.0;
    let u = normalize(sub(reference, scale(normal, dot(reference, normal))));
    let v = cross(normal, u);
    let origin = scale(normal, dot(p0, normal));

    let radius = diameter * 0.5;
    let circle: Vec<_> = (0..segments)
        .map(|i| {
            let angle = std::f64::consts::TAU * (i as f64 - 0.5) / segments as f64;
            [radius * angle.sin(), -radius * angle.cos()]
        })
        .collect();
    let overhang = (depth * 0.25).max(0.05);
    let mut cutters = EditMesh::new();
    let cutter_attr = Attribution {
        material: mesh
            .material_names
            .get(attr.material as usize)
            .map_or(0, |name| cutters.name_index_material(name)),
        label: mesh
            .label_names
            .get(attr.label as usize)
            .filter(|name| !name.is_empty())
            .map_or(0, |name| cutters.name_index_label(name)),
        tag: mesh
            .tag_names
            .get(attr.tag as usize)
            .map_or(-1, |name| cutters.tag_index(name, true)),
    };
    for &[cx, cy] in centers {
        let base = add(
            add(origin, add(scale(u, cx), scale(v, cy))),
            scale(normal, -depth),
        );
        let first = cutters.vertex_high_water;
        // Build a convex polygon cap in one piece. A fan would expose its internal spokes to BSP.
        let faces = append_extrude_polygon(&mut cutters, &circle, depth + overhang, cutter_attr)?;
        for vertex in first..cutters.vertex_high_water {
            let [x, y, z] = cutters.position(vertex);
            let [px, py, pz] = add(base, add(scale(v, x), add(scale(u, -y), scale(normal, z))));
            cutters.set_position(vertex, px, py, pz);
        }
        let (caps, walls) = faces.split_at(2);
        mark_role(&mut cutters, &caps[..1], cutter_attr.label, "hole-floor");
        mark_role(&mut cutters, walls, cutter_attr.label, "hole-wall");
    }
    boolean_op(mesh, &cutters, BooleanOp::Difference, tolerance)?;
    Ok(centers.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hole_cutter_carries_named_material_and_wall_and_floor_roles() {
        use crate::ops::primitives::append_box;

        let mut mesh = EditMesh::new();
        let body = mesh.name_index_material("alloy");
        let bore = mesh.name_index_material("bare-metal");
        let label = mesh.name_index_label("bolt-seat");
        let tag = mesh.tag_index("fastener", true);
        let faces = append_box(
            &mut mesh,
            [1.0, 0.4, 1.0],
            [1; 3],
            [0.0; 3],
            Attribution {
                material: body,
                ..Attribution::default()
            },
        )
        .unwrap();
        let top = faces
            .into_iter()
            .find(|&f| face_normal(&mesh, f)[1] > 0.99)
            .unwrap();
        hole_cut(
            &mut mesh,
            top,
            &[[0.0, 0.0]],
            0.2,
            0.1,
            8,
            Attribution {
                material: bore,
                label,
                tag,
            },
            1e-5,
        )
        .unwrap();
        let mut roles = HashSet::new();
        for face in mesh.faces() {
            let i = face as usize;
            if mesh.f_material[i] == body {
                continue;
            }
            assert_eq!(mesh.f_material[i], bore);
            assert_eq!(mesh.f_label[i], label);
            assert!(mesh.has_tag(face, tag));
            roles.insert(mesh.role_names[mesh.f_role[i] as usize].as_str());
        }
        assert_eq!(roles, HashSet::from(["hole-wall", "hole-floor"]));
    }

    #[test]
    fn loop_cut_splits_both_sides_of_an_edge_where_a_ring_ends() {
        let mut mesh = EditMesh::new();
        for [x, y, z] in [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
            [2.0, 0.5, 0.0],
        ] {
            mesh.add_vertex(x, y, z).unwrap();
        }
        mesh.add_face(&[0, 1, 2, 3], 0).unwrap();
        let end = mesh.add_face(&[2, 1, 4], 0).unwrap();
        for h in mesh.face_halves(end) {
            let [x, y, _] = mesh.position(mesh.h_vert[h as usize]);
            mesh.set_corner(CornerChannelKind::Uv0, h, &[x as f32, y as f32]);
        }
        let seam = mesh.find_half(1, 2) >> 1;
        mesh.e_flags[seam as usize] = EDGE_SHARP;
        loop_cut(&mut mesh, &[seam], 1).unwrap();
        assert_eq!(
            mesh.edges()
                .into_iter()
                .filter(|&e| mesh.is_boundary_edge(e))
                .count(),
            6
        );
        let middle = mesh
            .vertices()
            .into_iter()
            .find(|&v| mesh.position(v) == [1.0, 0.5, 0.0])
            .unwrap();
        for v in [1, 2] {
            let h = mesh.find_half(v, middle);
            assert_ne!(h, NONE);
            assert_eq!(mesh.e_flags[(h >> 1) as usize] & EDGE_SHARP, EDGE_SHARP);
        }
        let end = mesh
            .faces()
            .into_iter()
            .find(|&f| mesh.face_vertices(f).contains(&4))
            .unwrap();
        let half = mesh
            .face_halves(end)
            .into_iter()
            .find(|&h| mesh.h_vert[h as usize] == middle)
            .unwrap();
        assert_eq!(
            mesh.corner(CornerChannelKind::Uv0, half),
            Some(&[1.0, 0.5][..])
        );
    }

    #[test]
    fn shell_inner_wall_keeps_uvs_and_face_material() {
        let mut mesh = EditMesh::new();
        for [x, y, z] in [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]] {
            mesh.add_vertex(x, y, z).unwrap();
        }
        let material = mesh.name_index_material("paint");
        let label = mesh.name_index_label("wall");
        let f = mesh.add_face(&[0, 1, 2], material).unwrap();
        for h in mesh.face_halves(f) {
            let p = mesh.position(mesh.h_vert[h as usize]);
            mesh.set_corner(CornerChannelKind::Uv0, h, &[p[0] as f32, p[1] as f32]);
        }
        shell_faces(
            &mut mesh,
            &[f],
            0.1,
            -1,
            Attribution {
                label,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        let inner = mesh
            .faces()
            .into_iter()
            .find(|&g| mesh.role_names[mesh.f_role[g as usize] as usize] == "inner")
            .unwrap();
        assert_eq!(mesh.f_material[inner as usize], material);
        for h in mesh.face_halves(inner) {
            let p = mesh.position(mesh.h_vert[h as usize]);
            assert_eq!(
                mesh.corner(CornerChannelKind::Uv0, h),
                Some([p[0] as f32, p[1] as f32].as_slice())
            );
        }
    }
}
