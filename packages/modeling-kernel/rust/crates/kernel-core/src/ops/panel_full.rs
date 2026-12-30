//! Full-contract `panel_line_full` matching `panel.ts`:
//! - Edge path target (via `bevel_full`) or plane cut target (via `bisect_within`)
//! - `square` (floor `groove` + `lip` walls + `open_ends`), `v`, and `u` profiles
//! - Non-planar groove & neighbour triangulation, sharp rim marking, and volume-shrink diagnostics.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use crate::mesh::geom::{
    add, cross, dot, face_area, face_centroid, face_normal, length, normalize, scale, sub, Vec3,
};
use crate::mesh::rewrite::{
    merge_flags, rewrite_faces, rewrite_faces_with_parent, triangulate_loop, CornerSource,
    FaceRewrite,
};
use crate::mesh::{EditMesh, EDGE_SHARP, NONE};
use crate::ops::bevel_full::{bevel_full, BevelError, BevelFullOptions, BevelFullReport};
use crate::ops::primitives::{mark_role, Attribution};
use crate::ops::region::extrude_region_pub;
use crate::ops::wave2::plane_offset;

const MITER_LIMIT: f64 = 4.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PanelProfile {
    Square,
    V,
    U,
}

impl PanelProfile {
    fn divisions(self) -> &'static [f64] {
        match self {
            PanelProfile::Square => &[-1.0, 1.0],
            PanelProfile::V => &[-1.0, 0.0, 1.0],
            PanelProfile::U => &[-1.0, -0.5, 0.0, 0.5, 1.0],
        }
    }

    fn depth_at(self, u: f64) -> f64 {
        let t = u.clamp(0.0, 1.0);
        match self {
            PanelProfile::V => t,
            _ => (1.0 - (1.0 - t) * (1.0 - t)).sqrt(),
        }
    }
}

pub enum PanelTarget {
    Edges(Vec<i32>),
    Plane {
        faces: Vec<i32>,
        point: Vec3,
        normal: Vec3,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PanelClampMode {
    /// Binary-search V/U groove depth down to the largest safe non-inverting value
    /// above `2 * tolerance`, reporting `applied_depth`, `clamped`, `limited_faces`,
    /// and `limit_reason`.
    Clamp,
    /// Reject any groove that would collapse or invert a face at the requested depth
    /// without clamping, leaving `mesh` untouched.
    Strict,
}

pub struct PanelLineOptions {
    pub width: f64,
    pub depth: f64,
    pub profile: PanelProfile,
    pub material: Option<i32>,
    pub tolerance: f64,
}

pub struct PanelLineReport {
    pub counts: BTreeMap<String, usize>,
    pub bevel_report: Option<BevelFullReport>,
    pub off_depth_faces: usize,
    pub bent_end_faces: usize,
    pub volume_change_warn: Option<f64>,
    pub requested_depth: f64,
    pub applied_depth: f64,
    pub clamped: bool,
    pub limited_faces: Vec<i32>,
    pub limit_reason: Option<&'static str>,
}

fn fmt_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn fmt_vec3(v: Vec3) -> String {
    format!("[{},{},{}]", fmt_f64(v[0]), fmt_f64(v[1]), fmt_f64(v[2]))
}

fn point_segment_distance(p: Vec3, a: Vec3, b: Vec3) -> f64 {
    let ab = sub(b, a);
    let l2 = dot(ab, ab);
    let t = if l2 == 0.0 {
        0.0
    } else {
        (dot(sub(p, a), ab) / l2).clamp(0.0, 1.0)
    };
    length(sub(p, add(a, scale(ab, t))))
}

fn faces_volume(mesh: &EditMesh, faces: &[i32]) -> f64 {
    let mut vol = 0.0;
    for &f in faces {
        let vs = mesh.face_vertices(f);
        if vs.len() < 3 {
            continue;
        }
        let a = mesh.position(vs[0]);
        for i in 1..vs.len().saturating_sub(1) {
            vol += dot(a, cross(mesh.position(vs[i]), mesh.position(vs[i + 1])));
        }
    }
    vol / 6.0
}

fn is_closed_mesh(mesh: &EditMesh) -> bool {
    let edges = mesh.edges();
    !edges.is_empty() && edges.iter().all(|&e| !mesh.is_boundary_edge(e))
}

fn region_boundary_halves(mesh: &EditMesh, faces: &[i32]) -> Vec<i32> {
    let in_set: HashSet<i32> = faces.iter().copied().collect();
    let mut out = Vec::new();
    for &f in faces {
        for h in mesh.face_halves(f) {
            let other = mesh.h_face[(h ^ 1) as usize];
            if other == NONE || !in_set.contains(&other) {
                out.push(h);
            }
        }
    }
    out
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

/// Split faces in `only` that cross plane `(point, normal)`, updating neighbours with split
/// vertices without splitting them. Matches `cut.ts::bisectMesh(..., only)`.
fn bisect_within(
    mesh: &mut EditMesh,
    point: Vec3,
    normal: Vec3,
    tolerance: f64,
    only: &HashSet<i32>,
) -> Result<Vec<(i32, Vec<i32>)>, BevelError> {
    if !point.iter().chain(normal.iter()).all(|c| c.is_finite()) || length(normal) == 0.0 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "plane point and non-zero normal must be finite".to_string(),
            detail_json: format!(
                "{{\"point\":{},\"normal\":{}}}",
                fmt_vec3(point),
                fmt_vec3(normal)
            ),
            hint: None,
        });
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
        let fa = mesh.h_face[(e * 2) as usize];
        let fb = mesh.h_face[(e * 2 + 1) as usize];
        if !only.contains(&fa) && !only.contains(&fb) {
            continue;
        }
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
        let nv = mesh.add_vertex(pm[0], pm[1], pm[2]).map_err(|err| BevelError {
            code: "model-topology",
            message: err.reason,
            detail_json: "{}".to_string(),
            hint: None,
        })?;
        parent.insert(nv, (a, b));
        distance.insert(nv, 0.0);
        edge_split.insert(e, (nv, t));
    }
    if edge_split.is_empty() {
        return Ok(Vec::new());
    }

    let mut rewrites: Vec<FaceRewrite> = Vec::new();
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
        if !only.contains(&f) {
            if loop_cs.len() != halves.len() {
                rewrites.push(FaceRewrite {
                    face: f,
                    loops: vec![loop_cs],
                });
            }
            continue;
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
        let mut cut_verts: Vec<usize> = Vec::new();
        for i in 0..m {
            if signs[i] == 0 && crossing(i) {
                cut_verts.push(i);
            }
        }
        if cut_verts.len() < 2 {
            if loop_cs.len() != halves.len() {
                rewrites.push(FaceRewrite {
                    face: f,
                    loops: vec![loop_cs],
                });
            }
            continue;
        }
        let fnrm = face_normal(mesh, f);
        let dir = normalize(cross(fnrm, n));
        let proj = |i: usize| dot(mesh.position(loop_cs[i].v), dir);
        let mut ordered = cut_verts.clone();
        ordered.sort_by(|&a, &b| proj(a).total_cmp(&proj(b)));

        let mut split_loops: Vec<Vec<CornerSource>> = Vec::new();
        if ordered.len() == 2 {
            let i0 = ordered[0];
            let i1 = ordered[1];
            let mut l1 = Vec::new();
            let mut k = i0;
            loop {
                l1.push(loop_cs[k].clone());
                if k == i1 {
                    break;
                }
                k = (k + 1) % m;
            }
            let mut l2 = Vec::new();
            k = i1;
            loop {
                l2.push(loop_cs[k].clone());
                if k == i0 {
                    break;
                }
                k = (k + 1) % m;
            }
            if l1.len() >= 3 {
                split_loops.push(l1);
            }
            if l2.len() >= 3 {
                split_loops.push(l2);
            }
        } else {
            // Concave multi-crossing face: pair consecutive crossings along `dir`
            let mut next_edge: HashMap<usize, Vec<usize>> = HashMap::new();
            for i in 0..m {
                next_edge.entry(i).or_default().push((i + 1) % m);
            }
            for pair in ordered.chunks_exact(2) {
                next_edge.entry(pair[0]).or_default().push(pair[1]);
                next_edge.entry(pair[1]).or_default().push(pair[0]);
            }
            let mut used: HashSet<(usize, usize)> = HashSet::new();
            for start_side in [1i8, -1i8] {
                for i in 0..m {
                    let nxt = (i + 1) % m;
                    if used.contains(&(i, nxt)) {
                        continue;
                    }
                    let s0 = signs[i];
                    let s1 = signs[nxt];
                    if s0 == -start_side || s1 == -start_side || (s0 == 0 && s1 == 0) {
                        continue;
                    }
                    let mut lp = vec![loop_cs[i].clone()];
                    used.insert((i, nxt));
                    let mut cur = nxt;
                    let mut guard = 0usize;
                    while cur != i && guard <= m * 2 {
                        guard += 1;
                        lp.push(loop_cs[cur].clone());
                        let mut chosen = None;
                        if let Some(cands) = next_edge.get(&cur) {
                            // Prefer chord when on plane and next ring edge goes to wrong side
                            for &c in cands {
                                if used.contains(&(cur, c)) {
                                    continue;
                                }
                                if signs[c] != -start_side && (c != (cur + 1) % m || signs[cur] != 0 || signs[c] == start_side) {
                                    if c != (cur + 1) % m {
                                        chosen = Some(c);
                                        break;
                                    }
                                    if chosen.is_none() {
                                        chosen = Some(c);
                                    }
                                }
                            }
                        }
                        let Some(c) = chosen else {
                            break;
                        };
                        used.insert((cur, c));
                        cur = c;
                    }
                    if cur == i && lp.len() >= 3 {
                        split_loops.push(lp);
                    }
                }
            }
        }
        if split_loops.is_empty() {
            split_loops.push(loop_cs);
        }
        rewrites.push(FaceRewrite {
            face: f,
            loops: split_loops,
        });
    }

    let orig: Vec<i32> = rewrites.iter().map(|r| r.face).collect();
    let created = rewrite_faces_with_parent(mesh, &rewrites, &parent).map_err(|err| BevelError {
        code: "model-topology",
        message: err.reason,
        detail_json: "{}".to_string(),
        hint: None,
    })?;
    Ok(orig.into_iter().zip(created).collect())
}

fn plane_strip(
    mesh: &mut EditMesh,
    faces: &[i32],
    point: Vec3,
    normal: Vec3,
    half: f64,
    profile: PanelProfile,
    tolerance: f64,
) -> Result<(Vec<i32>, Vec3, Vec3), BevelError> {
    if !point.iter().chain(normal.iter()).all(|c| c.is_finite()) || length(normal) == 0.0 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "normal is finite and non-zero".to_string(),
            detail_json: format!(
                "{{\"point\":{},\"normal\":{}}}",
                fmt_vec3(point),
                fmt_vec3(normal)
            ),
            hint: None,
        });
    }
    let n = normalize(normal);
    let mut within: HashSet<i32> = faces.iter().copied().collect();
    for &frac in profile.divisions() {
        let p = add(point, scale(n, frac * half));
        let rewritten = bisect_within(mesh, p, n, tolerance, &within)?;
        let pieces: Vec<(i32, Vec<i32>)> = rewritten
            .into_iter()
            .filter(|(src, _)| within.contains(src))
            .collect();
        for (src, _) in &pieces {
            within.remove(src);
        }
        for (_, created) in pieces {
            for f in created {
                within.insert(f);
            }
        }
    }
    let mut strip: Vec<i32> = within
        .into_iter()
        .filter(|&f| {
            mesh.is_face_alive(f)
                && mesh
                    .face_vertices(f)
                    .into_iter()
                    .all(|v| dot(sub(mesh.position(v), point), n).abs() <= half + tolerance)
        })
        .collect();
    strip.sort_unstable();
    if strip.is_empty() {
        return Err(BevelError {
            code: "model-op-no-effect",
            message: "the panel plane crosses the selected faces".to_string(),
            detail_json: format!(
                "{{\"point\":{},\"normal\":{},\"faces\":{}}}",
                fmt_vec3(point),
                fmt_vec3(normal),
                faces.len()
            ),
            hint: Some(
                "move the plane onto the selected faces or select the faces it crosses".to_string(),
            ),
        });
    }
    Ok((strip, point, n))
}

fn incident_normals(mesh: &EditMesh, strip: &[i32]) -> BTreeMap<i32, Vec<Vec3>> {
    let mut inc: BTreeMap<i32, Vec<Vec3>> = BTreeMap::new();
    for &f in strip {
        let n = face_normal(mesh, f);
        for v in mesh.face_vertices(f) {
            inc.entry(v).or_default().push(n);
        }
    }
    inc
}

fn is_planar(mesh: &EditMesh, f: i32, tolerance: f64) -> bool {
    let n = face_normal(mesh, f);
    let lp = mesh.face_vertices(f);
    let p0 = mesh.position(lp[0]);
    lp.iter()
        .all(|&v| dot(sub(mesh.position(v), p0), n).abs() <= tolerance * 10.0)
}

fn planarize_faces(mesh: &mut EditMesh, faces: &[i32]) -> Result<BTreeMap<i32, Vec<i32>>, BevelError> {
    let mut unique: Vec<i32> = faces.to_vec();
    unique.sort_unstable();
    unique.dedup();
    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    for &f in &unique {
        let halves = mesh.face_halves(f);
        let corners: Vec<CornerSource> = halves
            .iter()
            .map(|&h| CornerSource::from_corner(mesh.h_vert[h as usize], h))
            .collect();
        let points: Vec<Vec3> = corners.iter().map(|c| mesh.position(c.v)).collect();
        let tris = if corners.len() == 4 {
            let ac = length(sub(points[2], points[0]));
            let bd = length(sub(points[3], points[1]));
            if ac <= bd {
                Some(vec![0, 1, 2, 0, 2, 3])
            } else {
                Some(vec![1, 2, 3, 1, 3, 0])
            }
        } else {
            triangulate_loop(&points)
        };
        let Some(tris) = tris else {
            return Err(BevelError {
                code: "model-degenerate",
                message: "every groove face can be triangulated".to_string(),
                detail_json: format!("{{\"face\":{f}}}"),
                hint: None,
            });
        };
        let loops: Vec<Vec<CornerSource>> = tris
            .chunks_exact(3)
            .map(|c| {
                vec![
                    corners[c[0]].clone(),
                    corners[c[1]].clone(),
                    corners[c[2]].clone(),
                ]
            })
            .collect();
        rewrites.push(FaceRewrite { face: f, loops });
    }
    if rewrites.is_empty() {
        return Ok(BTreeMap::new());
    }
    let orig: Vec<i32> = rewrites.iter().map(|r| r.face).collect();
    let done = rewrite_faces(mesh, &rewrites).map_err(|err| BevelError {
        code: "model-topology",
        message: err.reason,
        detail_json: "{}".to_string(),
        hint: None,
    })?;
    Ok(orig.into_iter().zip(done).collect())
}

fn open_ends(
    mesh: &mut EditMesh,
    walls: &[(i32, i32, i32)],
    ends: &HashSet<(i32, i32)>,
    tolerance: f64,
) -> Result<Vec<i32>, BevelError> {
    let mut by_face: BTreeMap<i32, Vec<(i32, i32, i32)>> = BTreeMap::new();
    let mut kept: Vec<i32> = Vec::new();
    for &(wall, a, b) in walls {
        let h = mesh.find_half(b, a);
        let outside = if h == NONE { NONE } else { mesh.h_face[h as usize] };
        let coplanar = if outside != NONE && mesh.f_material[outside as usize] == mesh.f_material[wall as usize] {
            let n = face_normal(mesh, outside);
            let p0 = mesh.position(a);
            mesh.face_vertices(wall)
                .into_iter()
                .all(|v| dot(sub(mesh.position(v), p0), n).abs() <= tolerance * 10.0)
        } else {
            false
        };
        if !ends.contains(&(a, b)) || !coplanar {
            kept.push(wall);
            continue;
        }
        by_face.entry(outside).or_default().push((wall, a, b));
    }
    if by_face.is_empty() {
        return Ok(kept);
    }
    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    let mut touched: BTreeSet<i32> = BTreeSet::new();
    let mut merged: HashSet<i32> = HashSet::new();
    for (outside, group) in by_face {
        let mut insert: HashMap<i32, Vec<CornerSource>> = HashMap::new();
        for (wall, _, b) in group {
            let halves = mesh.face_halves(wall);
            let start = halves
                .iter()
                .position(|&h| mesh.h_vert[h as usize] == b)
                .unwrap_or(0);
            let after: Vec<CornerSource> = [1, 2]
                .iter()
                .map(|&k| {
                    let h = halves[(start + k) % halves.len()];
                    CornerSource::from_corner(mesh.h_vert[h as usize], h)
                })
                .collect();
            insert.insert(b, after);
            for v in mesh.face_vertices(wall) {
                touched.insert(v);
            }
            merged.insert(wall);
            rewrites.push(FaceRewrite {
                face: wall,
                loops: Vec::new(),
            });
        }
        let mut lp: Vec<CornerSource> = Vec::new();
        for h in mesh.face_halves(outside) {
            let v = mesh.h_vert[h as usize];
            lp.push(CornerSource::from_corner(v, h));
            if let Some(extra) = insert.get(&v) {
                lp.extend(extra.iter().cloned());
            }
        }
        let mut changed = true;
        while changed {
            changed = false;
            let n = lp.len();
            if n <= 3 {
                break;
            }
            for i in 0..n {
                if lp[i].v == lp[(i + 2) % n].v {
                    let d1 = (i + 1) % n;
                    let d2 = (i + 2) % n;
                    lp = lp
                        .into_iter()
                        .enumerate()
                        .filter(|&(k, _)| k != d1 && k != d2)
                        .map(|(_, c)| c)
                        .collect();
                    changed = true;
                    break;
                }
            }
        }
        rewrites.push(FaceRewrite {
            face: outside,
            loops: vec![lp],
        });
    }
    rewrite_faces(mesh, &rewrites).map_err(|err| BevelError {
        code: "model-topology",
        message: err.reason,
        detail_json: "{}".to_string(),
        hint: None,
    })?;
    let mut used: HashSet<i32> = HashSet::new();
    for f in mesh.faces() {
        for v in mesh.face_vertices(f) {
            used.insert(v);
        }
    }
    for v in touched {
        if !used.contains(&v) {
            mesh.remove_vertex(v);
        }
    }
    Ok(kept
        .into_iter()
        .filter(|f| !merged.contains(f) && mesh.is_face_alive(*f))
        .collect())
}

/// Single authoritative groove builder for both edge-chain and selected-face-plane targets,
/// with explicit clamping vs strict rejection control and clamp diagnostics.
pub fn panel_line_full_with_mode(
    mesh: &mut EditMesh,
    target: PanelTarget,
    opts: &PanelLineOptions,
    clamp_mode: PanelClampMode,
    attr: Attribution,
) -> Result<PanelLineReport, BevelError> {
    if !opts.width.is_finite() || opts.width <= 0.0 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "width is finite and greater than 0".to_string(),
            detail_json: format!("{{\"width\":{}}}", fmt_f64(opts.width)),
            hint: None,
        });
    }
    if !opts.depth.is_finite() || opts.depth <= 0.0 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "depth is finite and greater than 0".to_string(),
            detail_json: format!("{{\"depth\":{}}}", fmt_f64(opts.depth)),
            hint: None,
        });
    }
    let backup = mesh.clone();
    match panel_line_full_inner(mesh, target, opts, clamp_mode, attr) {
        Ok(rep) => Ok(rep),
        Err(err) => {
            *mesh = backup;
            Err(err)
        }
    }
}

pub fn panel_line_full(
    mesh: &mut EditMesh,
    target: PanelTarget,
    opts: &PanelLineOptions,
    attr: Attribution,
) -> Result<PanelLineReport, BevelError> {
    panel_line_full_with_mode(mesh, target, opts, PanelClampMode::Clamp, attr)
}

fn panel_line_full_inner(
    mesh: &mut EditMesh,
    target: PanelTarget,
    opts: &PanelLineOptions,
    clamp_mode: PanelClampMode,
    attr: Attribution,
) -> Result<PanelLineReport, BevelError> {
    let profile = opts.profile;
    let half = opts.width * 0.5;
    let tolerance = opts.tolerance;
    let closed = is_closed_mesh(mesh);
    let volume_before = if closed {
        let fs = mesh.faces();
        faces_volume(mesh, &fs)
    } else {
        0.0
    };

    enum Across {
        Path(Vec<(Vec3, Vec3)>),
        Plane(Vec3, Vec3),
    }
    impl Across {
        fn dist(&self, p: Vec3) -> f64 {
            match self {
                Across::Path(segs) => segs
                    .iter()
                    .map(|&(a, b)| point_segment_distance(p, a, b))
                    .fold(f64::INFINITY, f64::min),
                Across::Plane(pt, n) => dot(sub(p, *pt), *n).abs(),
            }
        }
    }

    let mut bevel_report: Option<BevelFullReport> = None;
    let (mut strip, across) = match target {
        PanelTarget::Edges(edges) => {
            let path: Vec<(Vec3, Vec3)> = edges
                .iter()
                .map(|&e| {
                    let [a, b] = mesh.edge_vertices(e);
                    (mesh.position(a), mesh.position(b))
                })
                .collect();
            let b_opts = BevelFullOptions {
                width: half,
                segments: profile.divisions().len() - 1,
                material: opts.material,
                tolerance,
                per_edge: BTreeMap::new(),
            };
            let rep = bevel_full(mesh, &edges, &b_opts, attr)?;
            let mut s: Vec<i32> = Vec::new();
            if let Some(b) = rep.created.get("bevel") {
                s.extend_from_slice(b);
            }
            if let Some(c) = rep.created.get("corner") {
                s.extend_from_slice(c);
            }
            s.sort_unstable();
            bevel_report = Some(rep);
            (s, Across::Path(path))
        }
        PanelTarget::Plane {
            faces,
            point,
            normal,
        } => {
            let (s, pt, n) = plane_strip(mesh, &faces, point, normal, half, profile, tolerance)?;
            (s, Across::Plane(pt, n))
        }
    };

    let is_end = |mesh: &EditMesh, a: i32, b: i32| -> bool {
        across.dist(scale(add(mesh.position(a), mesh.position(b)), 0.5)) < half * 0.5
    };

    for h in region_boundary_halves(mesh, &strip) {
        let a = mesh.h_vert[h as usize];
        let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
        if !is_end(mesh, a, b) {
            let e = (h >> 1) as usize;
            mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SHARP);
        }
    }

    let before: Vec<Vec3> = strip.iter().map(|&f| face_normal(mesh, f)).collect();
    let incident = incident_normals(mesh, &strip);
    let mut role_of: BTreeMap<i32, &'static str> = BTreeMap::new();
    let mut neighbours: BTreeSet<i32> = BTreeSet::new();
    let mut off_depth_faces = 0usize;
    let mut applied_depth = opts.depth;
    let mut clamped = false;
    let mut limited_faces: Vec<i32> = Vec::new();
    let mut limit_reason: Option<&'static str> = None;

    let clamped_offset = |nrms: &[Vec3], d: f64| -> Vec3 {
        let limit = d.abs() * MITER_LIMIT;
        let mut mv = plane_offset(nrms, d);
        let reach = length(mv);
        if reach > limit && reach > 0.0 {
            mv = scale(mv, limit / reach);
        }
        mv
    };

    if profile == PanelProfile::Square {
        let mut targets: HashMap<i32, Vec3> = HashMap::new();
        for (&v, nrms) in &incident {
            targets.insert(v, add(mesh.position(v), clamped_offset(nrms, -opts.depth)));
        }
        let planes: Vec<(Vec3, Vec3)> = strip
            .iter()
            .map(|&f| (face_normal(mesh, f), face_centroid(mesh, f)))
            .collect();
        let boundary: Vec<(i32, i32)> = region_boundary_halves(mesh, &strip)
            .into_iter()
            .map(|h| (mesh.h_vert[h as usize], mesh.h_vert[mesh.h_next[h as usize] as usize]))
            .collect();
        let ends: HashSet<(i32, i32)> = boundary
            .iter()
            .copied()
            .filter(|&(a, b)| is_end(mesh, a, b))
            .collect();

        let (moved, walls) = extrude_region_pub(mesh, &strip, |v, orig| {
            targets.get(&v).copied().unwrap_or(orig)
        })
        .map_err(|err| BevelError {
            code: "model-topology",
            message: err.reason,
            detail_json: "{}".to_string(),
            hint: None,
        })?;

        for (i, &f) in moved.iter().enumerate() {
            let (pn, pp) = planes[i];
            if (dot(sub(face_centroid(mesh, f), pp), pn) + opts.depth).abs() > tolerance {
                off_depth_faces += 1;
            }
        }
        let wall_pairs: Vec<(i32, i32, i32)> = walls
            .into_iter()
            .zip(boundary)
            .map(|(w, (a, b))| (w, a, b))
            .collect();
        let opened = open_ends(mesh, &wall_pairs, &ends, tolerance)?;
        strip = moved;
        for &f in &strip {
            role_of.insert(f, "groove");
        }
        for f in opened {
            role_of.insert(f, "lip");
        }
    } else {
        let mut moves: Vec<(i32, Vec3, Vec3)> = Vec::new();
        for (&v, nrms) in &incident {
            let p = mesh.position(v);
            let u = 1.0 - across.dist(p) / half;
            if u <= 0.0 {
                continue;
            }
            let d = -opts.depth * profile.depth_at(u);
            moves.push((v, p, clamped_offset(nrms, d)));
        }
        let in_strip: HashSet<i32> = strip.iter().copied().collect();
        let moved_set: HashSet<i32> = moves.iter().map(|&(v, _, _)| v).collect();
        for f in mesh.faces() {
            if !in_strip.contains(&f)
                && mesh
                    .face_vertices(f)
                    .into_iter()
                    .any(|v| moved_set.contains(&v))
            {
                neighbours.insert(f);
            }
        }
        for &f in &strip {
            role_of.insert(f, "groove");
        }
        if profile == PanelProfile::U {
            for &f in &strip {
                if mesh
                    .face_vertices(f)
                    .into_iter()
                    .any(|v| !moved_set.contains(&v))
                {
                    role_of.insert(f, "lip");
                }
            }
        }
        let apply_and_collect = |mesh: &mut EditMesh, s: f64| -> (Vec<i32>, usize, usize) {
            for &(v, p, mv) in &moves {
                let q = add(p, scale(mv, s));
                mesh.set_position(v, q[0], q[1], q[2]);
            }
            let mut c = 0usize;
            let mut t = 0usize;
            let mut bad: BTreeSet<i32> = BTreeSet::new();
            for &f in role_of.keys() {
                if face_area(mesh, f) <= tolerance * tolerance {
                    c += 1;
                    bad.insert(f);
                }
            }
            for (i, &f) in strip.iter().enumerate() {
                if dot(face_normal(mesh, f), before[i]) <= 0.0 {
                    t += 1;
                    bad.insert(f);
                }
            }
            (bad.into_iter().collect(), c, t)
        };
        let (bad0, c0, t0) = apply_and_collect(mesh, 1.0);
        if c0 > 0 || t0 > 0 {
            let reason = match (c0 > 0, t0 > 0) {
                (true, true) => "collapsed-and-inverted",
                (true, false) => "collapsed",
                (false, true) => "inverted",
                _ => unreachable!(),
            };
            // Clamp V/U groove depth smoothly to the largest non-inverting scale on curved/narrow strips.
            let mut lo = 0.0f64;
            let mut hi = 1.0f64;
            for _ in 0..14 {
                let mid = 0.5 * (lo + hi);
                let (_, cm, tm) = apply_and_collect(mesh, mid);
                if cm == 0 && tm == 0 {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            let safe_depth = opts.depth * lo;
            if clamp_mode == PanelClampMode::Strict || safe_depth <= tolerance * 2.0 {
                for &(v, p, _) in &moves {
                    mesh.set_position(v, p[0], p[1], p[2]);
                }
                let faces_json = bad0
                    .iter()
                    .map(|f| f.to_string())
                    .collect::<Vec<_>>()
                    .join(",");
                return Err(BevelError {
                    code: "model-degenerate",
                    message: "every groove face keeps a non-zero area and its facing".to_string(),
                    detail_json: format!(
                        "{{\"collapsed\":{c0},\"turned\":{t0},\"width\":{},\"depth\":{},\"requestedDepth\":{},\"safeDepth\":{},\"reason\":\"{reason}\",\"limitedFaces\":[{faces_json}]}}",
                        fmt_f64(opts.width),
                        fmt_f64(opts.depth),
                        fmt_f64(opts.depth),
                        fmt_f64(safe_depth)
                    ),
                    hint: Some("reduce depth or widen the panel line".to_string()),
                });
            }
            let _ = apply_and_collect(mesh, lo);
            applied_depth = safe_depth;
            clamped = true;
            limited_faces = bad0;
            limit_reason = Some(reason);
        }
    }

    let mut final_bad: BTreeSet<i32> = BTreeSet::new();
    let mut collapsed = 0usize;
    let mut turned = 0usize;
    for &f in role_of.keys() {
        if face_area(mesh, f) <= tolerance * tolerance {
            collapsed += 1;
            final_bad.insert(f);
        }
    }
    for (i, &f) in strip.iter().enumerate() {
        if dot(face_normal(mesh, f), before[i]) <= 0.0 {
            turned += 1;
            final_bad.insert(f);
        }
    }
    if collapsed > 0 || turned > 0 {
        let reason = match (collapsed > 0, turned > 0) {
            (true, true) => "collapsed-and-inverted",
            (true, false) => "collapsed",
            (false, true) => "inverted",
            _ => unreachable!(),
        };
        let faces_json = final_bad
            .iter()
            .map(|f| f.to_string())
            .collect::<Vec<_>>()
            .join(",");
        return Err(BevelError {
            code: "model-degenerate",
            message: "every groove face keeps a non-zero area and its facing".to_string(),
            detail_json: format!(
                "{{\"collapsed\":{collapsed},\"turned\":{turned},\"width\":{},\"depth\":{},\"requestedDepth\":{},\"reason\":\"{reason}\",\"limitedFaces\":[{faces_json}]}}",
                fmt_f64(opts.width),
                fmt_f64(opts.depth),
                fmt_f64(opts.depth)
            ),
            hint: Some("reduce depth or widen the panel line".to_string()),
        });
    }

    let bent: Vec<i32> = neighbours
        .iter()
        .copied()
        .filter(|&f| !is_planar(mesh, f, tolerance))
        .collect();
    let mut to_split: Vec<i32> = role_of
        .keys()
        .copied()
        .filter(|&f| !is_planar(mesh, f, tolerance))
        .collect();
    to_split.extend_from_slice(&bent);
    let split = planarize_faces(mesh, &to_split)?;
    let mut remapped_limited: BTreeSet<i32> = BTreeSet::new();
    for f in limited_faces {
        if let Some(pieces) = split.get(&f) {
            for &p in pieces {
                remapped_limited.insert(p);
            }
        } else {
            remapped_limited.insert(f);
        }
    }
    let limited_faces: Vec<i32> = remapped_limited.into_iter().collect();
    let mut assigned: Vec<(i32, &'static str)> = Vec::new();
    for (src, pieces) in split {
        if let Some(role) = role_of.remove(&src) {
            for f in pieces {
                assigned.push((f, role));
            }
        }
    }
    for (f, role) in assigned {
        role_of.insert(f, role);
    }

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for role in ["groove", "lip"] {
        let fs: Vec<i32> = role_of
            .iter()
            .filter(|&(_, &r)| r == role)
            .map(|(&f, _)| f)
            .collect();
        if !fs.is_empty() {
            mark_role(mesh, &fs, attr.label, role);
            counts.insert(role.to_string(), fs.len());
        }
    }
    for &f in role_of.keys() {
        if let Some(m) = opts.material {
            mesh.f_material[f as usize] = m;
        }
        if attr.tag >= 0 {
            mesh.add_tag(f, attr.tag);
        }
        for h in mesh.face_halves(f) {
            let nb = mesh.h_face[(h ^ 1) as usize];
            if !role_of.contains_key(&nb) {
                let e = (h >> 1) as usize;
                mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SHARP);
            }
        }
    }

    let mut volume_change_warn = None;
    if closed {
        let fs = mesh.faces();
        let change = faces_volume(mesh, &fs) - volume_before;
        if change >= 0.0 {
            volume_change_warn = Some(change);
        }
    }

    Ok(PanelLineReport {
        counts,
        bevel_report,
        off_depth_faces,
        bent_end_faces: bent.len(),
        volume_change_warn,
        requested_depth: opts.depth,
        applied_depth,
        clamped,
        limited_faces,
        limit_reason,
    })
}
