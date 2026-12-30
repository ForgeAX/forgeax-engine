//! Full-contract `shell_full` and `unit_offsets_full` matching `shell.ts`:
//! - `in`/`out`/`both` directions, `open` faces, `taper` (chord/fan poke + Dijkstra surface distance)
//! - `RayGrid` clearance + bisection face-collapse feasibility, `miterCollapse` band plan
//! - Multi-part `partRelief` (using `PrimitiveGrid` + exact `triangle_distance`)
//! - Return flanges (`reach`, `depth`, `radius`, `round`, `at` face subset), `untwist`, and
//!   concentric/skin bend rounding via `bevel_full`
//! - Exact diagnostics (`clamped`, `band`, `mitered`, `split`, `thickness`/`nearWalls`, `crossings`).

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap, HashSet, VecDeque};

use crate::dmath::atan2;
use crate::mesh::geom::{
    add, cross, dot, face_centroid, face_normal, length, newell, normalize, scale, sub, Vec3,
};
use crate::mesh::rewrite::{
    merge_flags, rewrite_faces, rewrite_faces_with_parent, triangulate_loop, CornerSource,
    FaceRewrite,
};
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SHARP, NONE};
use crate::ops::bevel_full::{
    bevel_full, BevelError, BevelFullOptions, BevelFullReport, PerEdgeBevel,
};
use crate::ops::intersect::{edge_components, face_contacts, point_triangle_distance, Contact};
use crate::ops::primitives::mark_role;
use crate::ops::remesh_query::{triangle_distance, PrimitiveGrid};
use crate::ops::wave2::plane_offset;

const MIN_SHARE: f64 = 1e-3;
const MITER_LIMIT: f64 = 4.0;
const CLAMP_MARGIN: f64 = 0.95;
const LOCATION_LIMIT: usize = 16;
const CURVED_TOLERANCE: f64 = 1e-3;
const MITER_ROUNDS: usize = 8;
const ANGLE_EPSILON: f64 = 1e-6;
const ROUND_SEGMENTS: usize = 6;
const FOLD_WALL: f64 = 0.04;
const RELIEF_FLOOR: f64 = 1.0 / 3.0;
const RELIEF_STEPS: usize = 30;
const RELIEF_ROUNDS: usize = 8;
const CONTACT: f64 = 1e-6;
const CROSSING_PAIRS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellDirection {
    In,
    Out,
    Both,
}

impl ShellDirection {
    fn factors(self) -> [f64; 2] {
        match self {
            ShellDirection::In => [0.0, -1.0],
            ShellDirection::Out => [1.0, 0.0],
            ShellDirection::Both => [0.5, -0.5],
        }
    }
}

#[derive(Debug, Clone)]
pub struct ShellFoldSpec {
    pub reach: f64,
    pub depth: f64,
    pub radius: f64,
    pub round: f64,
    pub at: Option<HashSet<i32>>,
}

#[derive(Debug, Clone)]
pub struct ShellFullOptions {
    pub thickness: f64,
    pub direction: ShellDirection,
    pub clamp: bool,
    pub taper: Option<f64>,
    pub folds: Vec<ShellFoldSpec>,
    pub label: i32,
    pub tolerance: f64,
}

#[derive(Debug, Clone)]
pub struct ShellDiagnostic {
    pub severity: &'static str,
    pub message: String,
    pub detail_json: String,
}

#[derive(Debug, Clone)]
pub struct ShellFullReport {
    pub counts: BTreeMap<String, usize>,
    pub inner: Vec<i32>,
    pub rims: Vec<i32>,
    pub diagnostics: Vec<ShellDiagnostic>,
    pub bevel_report: Option<BevelFullReport>,
    pub requested_thickness: f64,
    pub applied_thickness: f64,
    pub clamped: bool,
    pub limited_by: Option<&'static str>,
    pub max_thickness: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct UnitOffsetsReport {
    pub unit: BTreeMap<i32, Vec3>,
    pub mitered: Vec<i32>,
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

fn fmt_i32_list(items: &[i32]) -> String {
    let s: Vec<String> = items.iter().map(|v| v.to_string()).collect();
    format!("[{}]", s.join(","))
}

fn fmt_vec3_list(items: &[Vec3]) -> String {
    let s: Vec<String> = items.iter().map(|&p| fmt_vec3(p)).collect();
    format!("[{}]", s.join(","))
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

// ---- Moller-Trumbore RayGrid (thickness.ts) -----------------------------------------------

struct RayTri {
    face: i32,
    a: Vec3,
    b: Vec3,
    c: Vec3,
}

fn ray_hit(origin: Vec3, direction: Vec3, t: &RayTri) -> Option<f64> {
    let e1 = sub(t.b, t.a);
    let e2 = sub(t.c, t.a);
    let p = cross(direction, e2);
    let det = dot(e1, p);
    if det.abs() < 1e-15 {
        return None;
    }
    let s = sub(origin, t.a);
    let u = dot(s, p) / det;
    if !(0.0..=1.0).contains(&u) {
        return None;
    }
    let q = cross(s, e1);
    let v = dot(direction, q) / det;
    if v < 0.0 || u + v > 1.0 {
        return None;
    }
    Some(dot(e2, q) / det)
}

struct RayGrid {
    cell: f64,
    grid: HashMap<(i64, i64, i64), Vec<usize>>,
    tris: Vec<RayTri>,
}

impl RayGrid {
    fn new(mesh: &EditMesh, reach: f64, faces: &[i32]) -> Self {
        let mut tris = Vec::new();
        for &f in faces {
            let pts: Vec<Vec3> = mesh
                .face_vertices(f)
                .into_iter()
                .map(|v| mesh.position(v))
                .collect();
            let Some(indices) = triangulate_loop(&pts) else {
                continue;
            };
            for chunk in indices.chunks_exact(3) {
                tris.push(RayTri {
                    face: f,
                    a: pts[chunk[0]],
                    b: pts[chunk[1]],
                    c: pts[chunk[2]],
                });
            }
        }
        let mut extent = 0.0f64;
        let mut sizes = Vec::with_capacity(tris.len());
        for t in &tris {
            let mut size = 0.0f64;
            for k in 0..3 {
                let span = t.a[k].max(t.b[k]).max(t.c[k]) - t.a[k].min(t.b[k]).min(t.c[k]);
                size = size.max(span);
            }
            sizes.push(size);
            extent = extent.max(size);
        }
        sizes.sort_by(|a, b| a.total_cmp(b));
        let typical = if sizes.is_empty() {
            0.0
        } else {
            sizes[sizes.len() >> 1]
        };
        let cell = reach.max(typical * 0.5).max(extent / 1024.0).max(1e-9);
        let mut grid: HashMap<(i64, i64, i64), Vec<usize>> = HashMap::new();
        for (idx, t) in tris.iter().enumerate() {
            let x0 = (t.a[0].min(t.b[0]).min(t.c[0]) / cell).floor() as i64;
            let x1 = (t.a[0].max(t.b[0]).max(t.c[0]) / cell).floor() as i64;
            let y0 = (t.a[1].min(t.b[1]).min(t.c[1]) / cell).floor() as i64;
            let y1 = (t.a[1].max(t.b[1]).max(t.c[1]) / cell).floor() as i64;
            let z0 = (t.a[2].min(t.b[2]).min(t.c[2]) / cell).floor() as i64;
            let z1 = (t.a[2].max(t.b[2]).max(t.c[2]) / cell).floor() as i64;
            for x in x0..=x1 {
                for y in y0..=y1 {
                    for z in z0..=z1 {
                        grid.entry((x, y, z)).or_default().push(idx);
                    }
                }
            }
        }
        Self { cell, grid, tris }
    }

    fn cast(
        &self,
        origin: Vec3,
        direction: Vec3,
        max_distance: f64,
        skip: impl Fn(i32) -> bool,
    ) -> Option<(f64, i32)> {
        let minimum = 1e-12;
        let end = [
            origin[0] + direction[0] * max_distance,
            origin[1] + direction[1] * max_distance,
            origin[2] + direction[2] * max_distance,
        ];
        let x0 = (origin[0].min(end[0]) / self.cell).floor() as i64;
        let x1 = (origin[0].max(end[0]) / self.cell).floor() as i64;
        let y0 = (origin[1].min(end[1]) / self.cell).floor() as i64;
        let y1 = (origin[1].max(end[1]) / self.cell).floor() as i64;
        let z0 = (origin[2].min(end[2]) / self.cell).floor() as i64;
        let z1 = (origin[2].max(end[2]) / self.cell).floor() as i64;
        let mut best = f64::INFINITY;
        let mut face = -1i32;
        for x in x0..=x1 {
            for y in y0..=y1 {
                for z in z0..=z1 {
                    if let Some(list) = self.grid.get(&(x, y, z)) {
                        for &idx in list {
                            let t = &self.tris[idx];
                            if skip(t.face) {
                                continue;
                            }
                            if let Some(d) = ray_hit(origin, direction, t) {
                                if d > minimum && d < best {
                                    best = d;
                                    face = t.face;
                                }
                            }
                        }
                    }
                }
            }
        }
        if best <= max_distance {
            Some((best, face))
        } else {
            None
        }
    }
}

// ---- Plan & Unit Offsets ------------------------------------------------------------------

#[derive(Clone)]
struct Plan {
    region: Vec<i32>,
    vertices: Vec<i32>,
    unit: BTreeMap<i32, Vec3>,
    mitered: Vec<i32>,
    rims: Vec<i32>,
    normals: HashMap<i32, Vec3>,
    band: Option<Vec<i32>>,
    sides: Option<[BTreeMap<i32, Vec3>; 2]>,
}

impl Plan {
    #[inline]
    fn side_unit(&self, side: usize, v: i32) -> Vec3 {
        if let Some(sides) = &self.sides {
            sides[side][&v]
        } else {
            self.unit[&v]
        }
    }
}

fn vertex_displacement(corners: &[(Vec3, f64)]) -> Vec3 {
    let mut distinct: Vec<Vec3> = Vec::new();
    for &(normal, _) in corners {
        if !distinct.iter().any(|&n| dot(n, normal) > 1.0 - 1e-12) {
            distinct.push(normal);
        }
    }
    if distinct.len() <= 3 {
        return plane_offset(&distinct, 1.0);
    }
    let mut sum = [0.0; 3];
    for &(n, a) in corners {
        sum = add(sum, scale(n, a));
    }
    let pseudo = normalize(sum);
    let mut num = 0.0;
    let mut den = 0.0;
    for &(n, a) in corners {
        let c = dot(pseudo, n);
        num += a * c;
        den += a * c * c;
    }
    if den > 0.0 {
        scale(pseudo, num / den)
    } else {
        [0.0; 3]
    }
}

fn build_plan(mesh: &EditMesh, faces: &[i32], open: &[i32]) -> Result<Plan, BevelError> {
    let all: HashSet<i32> = faces.iter().copied().collect();
    let strays: Vec<i32> = open.iter().copied().filter(|f| !all.contains(f)).collect();
    if !strays.is_empty() {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "open faces are among the shelled faces".to_string(),
            detail_json: format!(
                "{{\"faces\":{}}}",
                fmt_i32_list(&strays[..strays.len().min(LOCATION_LIMIT)])
            ),
            hint: None,
        });
    }
    let opening: HashSet<i32> = open.iter().copied().collect();
    let region: Vec<i32> = faces
        .iter()
        .copied()
        .filter(|f| !opening.contains(f))
        .collect();
    if region.is_empty() {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "faces remain after removing the open faces".to_string(),
            detail_json: format!("{{\"open\":{}}}", open.len()),
            hint: None,
        });
    }
    let mut attached: BTreeSet<i32> = BTreeSet::new();
    for &f in faces {
        for h in mesh.face_halves(f) {
            let other = mesh.h_face[(h ^ 1) as usize];
            if other != NONE && !all.contains(&other) {
                attached.insert(other);
            }
        }
    }
    if !attached.is_empty() {
        let nbrs: Vec<i32> = attached.into_iter().collect();
        return Err(BevelError {
            code: "model-precondition",
            message: "the shelled faces are whole parts: no edge borders an unselected face"
                .to_string(),
            detail_json: format!(
                "{{\"faces\":{},\"count\":{}}}",
                fmt_i32_list(&nbrs[..nbrs.len().min(LOCATION_LIMIT)]),
                nbrs.len()
            ),
            hint: Some(
                "select every face of the part (for example sel.tag('body').connected()), or disconnect() it first".to_string(),
            ),
        });
    }

    let mut normals: HashMap<i32, Vec3> = HashMap::new();
    for &f in &region {
        let n = face_normal(mesh, f);
        if length(n) == 0.0 {
            return Err(BevelError {
                code: "model-degenerate",
                message: "every shelled face has a normal".to_string(),
                detail_json: format!("{{\"face\":{f}}}"),
                hint: None,
            });
        }
        normals.insert(f, n);
    }

    let mut corners: BTreeMap<i32, Vec<(Vec3, f64)>> = BTreeMap::new();
    let mut rims: Vec<i32> = Vec::new();
    for &f in &region {
        let nf = normals[&f];
        for h in mesh.face_halves(f) {
            let v = mesh.h_vert[h as usize];
            let here = mesh.position(v);
            let prev = sub(mesh.position(mesh.h_vert[mesh.h_prev[h as usize] as usize]), here);
            let next = sub(mesh.position(mesh.h_vert[mesh.h_next[h as usize] as usize]), here);
            let angle = atan2(length(cross(next, prev)), dot(next, prev));
            corners.entry(v).or_default().push((nf, angle));
            let twin = mesh.h_face[(h ^ 1) as usize];
            if twin == NONE || opening.contains(&twin) {
                rims.push(h);
            }
        }
    }

    let mut unit: BTreeMap<i32, Vec3> = BTreeMap::new();
    let mut mitered: Vec<i32> = Vec::new();
    let vertices: Vec<i32> = corners.keys().copied().collect();
    for &v in &vertices {
        let list = &corners[&v];
        let mut d = vertex_displacement(list);
        let reach = length(d);
        if !(reach > 0.0) || !reach.is_finite() {
            return Err(BevelError {
                code: "model-degenerate",
                message: "every shelled vertex has a defined offset direction".to_string(),
                detail_json: format!("{{\"vertex\":{v},\"point\":{}}}", fmt_vec3(mesh.position(v))),
                hint: None,
            });
        }
        if reach > MITER_LIMIT {
            d = scale(d, MITER_LIMIT / reach);
            mitered.push(v);
        }
        unit.insert(v, d);
    }

    Ok(Plan {
        region,
        vertices,
        unit,
        mitered,
        rims,
        normals,
        band: None,
        sides: None,
    })
}

pub fn unit_offsets_full(mesh: &EditMesh, faces: &[i32]) -> Result<UnitOffsetsReport, BevelError> {
    let p = build_plan(mesh, faces, &[])?;
    Ok(UnitOffsetsReport {
        unit: p.unit,
        mitered: p.mitered,
    })
}

// ---- Taper helpers ------------------------------------------------------------------------

fn poke_edge_faces(
    mesh: &mut EditMesh,
    faces: &[i32],
    open: &[i32],
) -> Result<Vec<i32>, BevelError> {
    let opening: HashSet<i32> = open.iter().copied().collect();
    let walled: Vec<i32> = faces
        .iter()
        .copied()
        .filter(|f| !opening.contains(f))
        .collect();
    let in_region: HashSet<i32> = walled.iter().copied().collect();
    let boundary_of = |mesh: &EditMesh, list: &[i32]| -> HashSet<i32> {
        let mut on = HashSet::new();
        for &f in list {
            for h in mesh.face_halves(f) {
                let twin = mesh.h_face[(h ^ 1) as usize];
                if twin != NONE && !opening.contains(&twin) {
                    continue;
                }
                on.insert(mesh.h_vert[h as usize]);
                on.insert(mesh.h_vert[mesh.h_next[h as usize] as usize]);
            }
        }
        on
    };

    let mut on = boundary_of(mesh, &walled);
    let mut middle: HashMap<i32, i32> = HashMap::new();
    let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
    for &f in &walled {
        for h in mesh.face_halves(f) {
            let twin = mesh.h_face[(h ^ 1) as usize];
            let a = mesh.h_vert[h as usize];
            let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
            let e = h >> 1;
            if twin == NONE
                || !in_region.contains(&twin)
                || !on.contains(&a)
                || !on.contains(&b)
                || middle.contains_key(&e)
            {
                continue;
            }
            let pa = mesh.position(a);
            let pb = mesh.position(b);
            let m = mesh
                .add_vertex((pa[0] + pb[0]) * 0.5, (pa[1] + pb[1]) * 0.5, (pa[2] + pb[2]) * 0.5)
                .map_err(BevelError::from_kernel)?;
            middle.insert(e, m);
            parent.insert(m, (a, b));
        }
    }

    let mut region = walled.clone();
    if !middle.is_empty() {
        let touched: Vec<i32> = walled
            .iter()
            .copied()
            .filter(|&f| mesh.face_halves(f).into_iter().any(|h| middle.contains_key(&(h >> 1))))
            .collect();
        let rewrites: Vec<FaceRewrite> = touched
            .iter()
            .map(|&f| {
                let mut lp = Vec::new();
                for h in mesh.face_halves(f) {
                    lp.push(CornerSource::from_corner(mesh.h_vert[h as usize], h));
                    if let Some(&m) = middle.get(&(h >> 1)) {
                        lp.push(CornerSource::from_interp(
                            m,
                            h,
                            mesh.h_next[h as usize],
                            0.5,
                        ));
                    }
                }
                FaceRewrite {
                    face: f,
                    loops: vec![lp],
                }
            })
            .collect();
        let split = rewrite_faces_with_parent(mesh, &rewrites, &parent)
            .map_err(BevelError::from_kernel)?;
        let changed: HashSet<i32> = touched.into_iter().collect();
        region = walled
            .into_iter()
            .filter(|f| !changed.contains(f))
            .chain(split.into_iter().flatten())
            .collect();
        on = boundary_of(mesh, &region);
    }

    let mut keep = Vec::new();
    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    for &f in &region {
        let halves = mesh.face_halves(f);
        let n = halves.len();
        let corners: Vec<bool> = halves
            .iter()
            .map(|&h| on.contains(&mesh.h_vert[h as usize]))
            .collect();
        let mut across = false;
        for i in 0..n {
            if !corners[i] {
                continue;
            }
            for j in 0..n {
                if corners[j] && j != i && (j + n - i) % n != 1 && (i + n - j) % n != 1 {
                    across = true;
                    break;
                }
            }
            if across {
                break;
            }
        }
        if !across {
            keep.push(f);
            continue;
        }
        let c = face_centroid(mesh, f);
        let center = mesh
            .add_vertex(c[0], c[1], c[2])
            .map_err(BevelError::from_kernel)?;
        let inv = 1.0 / (n as f64);
        let mid = CornerSource::from_weights(
            center,
            halves.iter().map(|&h| (h, inv)).collect::<Vec<_>>(),
        );
        let mut loops = Vec::with_capacity(n);
        for i in 0..n {
            let h = halves[i];
            let next = halves[(i + 1) % n];
            loops.push(vec![
                CornerSource::from_corner(mesh.h_vert[h as usize], h),
                CornerSource::from_corner(mesh.h_vert[next as usize], next),
                mid.clone(),
            ]);
        }
        rewrites.push(FaceRewrite { face: f, loops });
    }
    let fanned = if rewrites.is_empty() {
        Vec::new()
    } else {
        rewrite_faces(mesh, &rewrites).map_err(BevelError::from_kernel)?
    };
    let mut out = keep;
    out.extend(fanned.into_iter().flatten());
    out.extend(faces.iter().copied().filter(|f| opening.contains(f)));
    Ok(out)
}

#[derive(Clone, Copy)]
struct HeapNode {
    d: f64,
    v: i32,
}
impl PartialEq for HeapNode {
    fn eq(&self, other: &Self) -> bool {
        self.d.to_bits() == other.d.to_bits() && self.v == other.v
    }
}
impl Eq for HeapNode {}
impl PartialOrd for HeapNode {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for HeapNode {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .d
            .total_cmp(&self.d)
            .then_with(|| other.v.cmp(&self.v))
    }
}

fn surface_distance(mesh: &EditMesh, region: &[i32], sources: &[i32]) -> HashMap<i32, f64> {
    let mut around: HashMap<i32, BTreeSet<i32>> = HashMap::new();
    for &f in region {
        let lp = mesh.face_vertices(f);
        for i in 0..lp.len() {
            let a = lp[i];
            let b = lp[(i + 1) % lp.len()];
            around.entry(a).or_default().insert(b);
            around.entry(b).or_default().insert(a);
        }
    }
    let mut dist: HashMap<i32, f64> = HashMap::new();
    let mut heap: BinaryHeap<HeapNode> = BinaryHeap::new();
    for &v in sources {
        dist.insert(v, 0.0);
        heap.push(HeapNode { d: 0.0, v });
    }
    while let Some(HeapNode { d, v }) = heap.pop() {
        if d > dist.get(&v).copied().unwrap_or(f64::INFINITY) {
            continue;
        }
        let p = mesh.position(v);
        if let Some(nbrs) = around.get(&v) {
            for &x in nbrs {
                let q = mesh.position(x);
                let next = d + length(sub(p, q));
                if next < dist.get(&x).copied().unwrap_or(f64::INFINITY) {
                    dist.insert(x, next);
                    heap.push(HeapNode { d: next, v: x });
                }
            }
        }
    }
    dist
}

fn taper_share(
    mesh: &EditMesh,
    p: &Plan,
    taper: f64,
) -> Result<HashMap<i32, f64>, BevelError> {
    let mut bset: BTreeSet<i32> = BTreeSet::new();
    for &h in &p.rims {
        bset.insert(mesh.h_vert[h as usize]);
        bset.insert(mesh.h_vert[mesh.h_next[h as usize] as usize]);
    }
    let boundary: Vec<i32> = bset.iter().copied().collect();
    if boundary.is_empty() {
        return Err(BevelError {
            code: "model-precondition",
            message: "a tapered shell has open boundary edges to taper to".to_string(),
            detail_json: format!("{{\"taper\":{}}}", fmt_f64(taper)),
            hint: Some(
                "the faces form a closed surface: shell without taper, or open it first"
                    .to_string(),
            ),
        });
    }
    let dist = surface_distance(mesh, &p.region, &boundary);
    let mut farthest = 0.0f64;
    for &v in &p.vertices {
        farthest = farthest.max(dist.get(&v).copied().unwrap_or(0.0));
    }
    if farthest <= taper {
        return Err(BevelError {
            code: "model-precondition",
            message:
                "the taper is shorter than the distance from the boundary to the panel interior"
                    .to_string(),
            detail_json: format!(
                "{{\"taper\":{},\"maxTaper\":{}}}",
                fmt_f64(taper),
                fmt_f64(farthest)
            ),
            hint: Some(
                "reduce taper below detail.maxTaper so the wall reaches full thickness somewhere"
                    .to_string(),
            ),
        });
    }
    for &f in &p.region {
        if mesh.face_vertices(f).into_iter().all(|v| bset.contains(&v)) {
            return Err(BevelError {
                code: "model-precondition",
                message: "every face has a vertex off the open boundary".to_string(),
                detail_json: format!("{{\"face\":{f},\"point\":{}}}", fmt_vec3(face_centroid(mesh, f))),
                hint: Some(
                    "a face lying entirely on the boundary would collapse onto its copy: subdivide that strip first".to_string(),
                ),
            });
        }
    }
    let mut shares = HashMap::with_capacity(p.vertices.len());
    for &v in &p.vertices {
        let s = if bset.contains(&v) {
            0.0
        } else {
            (dist.get(&v).copied().unwrap_or(taper) / taper).clamp(MIN_SHARE, 1.0)
        };
        shares.insert(v, s);
    }
    Ok(shares)
}

// ---- Feasibility & Miter Collapse ---------------------------------------------------------

#[inline]
fn share_of(taper_map: Option<&HashMap<i32, f64>>, v: i32) -> f64 {
    taper_map.and_then(|m| m.get(&v).copied()).unwrap_or(1.0)
}

fn collapsed_faces(
    mesh: &EditMesh,
    p: &Plan,
    factors: [f64; 2],
    t: f64,
    tolerance: f64,
    taper_map: Option<&HashMap<i32, f64>>,
    folded: bool,
) -> Vec<i32> {
    let mut out = Vec::new();
    for &f in &p.region {
        let lp = mesh.face_vertices(f);
        let nrm = p.normals[&f];
        let mut bad = false;
        for (side, &k) in factors.iter().enumerate() {
            if k == 0.0 {
                continue;
            }
            let pts: Vec<Vec3> = lp
                .iter()
                .map(|&v| {
                    add(
                        mesh.position(v),
                        scale(p.side_unit(side, v), k * t * share_of(taper_map, v)),
                    )
                })
                .collect();
            let area = newell(&pts);
            if dot(area, nrm) <= tolerance * tolerance {
                bad = true;
                break;
            }
            let Some(tris) = triangulate_loop(&pts) else {
                bad = true;
                break;
            };
            if folded {
                for chunk in tris.chunks_exact(3) {
                    let a = pts[chunk[0]];
                    let b = pts[chunk[1]];
                    let c = pts[chunk[2]];
                    if dot(cross(sub(b, a), sub(c, a)), area) <= 0.0 {
                        bad = true;
                        break;
                    }
                }
                if bad {
                    break;
                }
            }
        }
        if bad {
            out.push(f);
        }
    }
    out
}

struct Feasibility {
    thickness: f64,
    by_collapse: bool,
    elements: Vec<i32>,
    point: Option<Vec3>,
}

fn feasible_thickness(
    mesh: &EditMesh,
    p: &Plan,
    factors: [f64; 2],
    requested: f64,
    tolerance: f64,
    open: &[i32],
    taper_map: Option<&HashMap<i32, f64>>,
) -> Feasibility {
    let opening: HashSet<i32> = open.iter().copied().collect();
    let mut incident: HashMap<i32, HashSet<i32>> = HashMap::new();
    for &f in &p.region {
        for v in mesh.face_vertices(f) {
            incident.entry(v).or_default().insert(f);
        }
    }
    let mut reach = 0.0f64;
    if let Some(sides) = &p.sides {
        for s in sides {
            for &d in s.values() {
                reach = reach.max(length(d));
            }
        }
    } else {
        for &d in p.unit.values() {
            reach = reach.max(length(d));
        }
    }
    let non_open: Vec<i32> = mesh
        .faces()
        .into_iter()
        .filter(|f| !opening.contains(f))
        .collect();
    let grid = RayGrid::new(mesh, 2.0 * requested * reach, &non_open);
    let in_region: HashSet<i32> = p.region.iter().copied().collect();
    let mut clearance = f64::INFINITY;
    let mut tight: Vec<(i32, f64)> = Vec::new();
    for &v in &p.vertices {
        let own = &incident[&v];
        let part = share_of(taper_map, v);
        if part == 0.0 {
            continue;
        }
        for (side, &k) in factors.iter().enumerate() {
            if k == 0.0 {
                continue;
            }
            let d = p.side_unit(side, v);
            let size = length(d);
            let sign_k = if k > 0.0 { 1.0 } else { -1.0 };
            let ray = scale(d, sign_k / size);
            let travel = k.abs() * size * part;
            // approach = 2 (region faces except own)
            {
                let span = 2.0 * travel;
                if let Some((dist, _)) = grid.cast(mesh.position(v), ray, span * requested, |f| {
                    own.contains(&f) || !in_region.contains(&f)
                }) {
                    let vlim = dist / span;
                    tight.push((v, vlim));
                    clearance = clearance.min(vlim);
                }
            }
            // approach = 1 (non-region faces)
            {
                let span = travel;
                if let Some((dist, _)) = grid.cast(mesh.position(v), ray, span * requested, |f| {
                    in_region.contains(&f)
                }) {
                    let vlim = dist / span;
                    tight.push((v, vlim));
                    clearance = clearance.min(vlim);
                }
            }
        }
    }

    let cap = requested.min(clearance);
    let at_req = collapsed_faces(mesh, p, factors, cap, tolerance, taper_map, false);
    let mut collapse = f64::INFINITY;
    if !at_req.is_empty() {
        let mut lo = 0.0;
        let mut hi = cap;
        for _ in 0..40 {
            let mid = (lo + hi) * 0.5;
            if !collapsed_faces(mesh, p, factors, mid, tolerance, taper_map, false).is_empty() {
                hi = mid;
            } else {
                lo = mid;
            }
        }
        collapse = lo;
    }
    if collapse < clearance - tolerance && collapse < requested {
        let first = at_req[0];
        return Feasibility {
            thickness: collapse,
            by_collapse: true,
            elements: at_req[..at_req.len().min(LOCATION_LIMIT)].to_vec(),
            point: Some(face_centroid(mesh, first)),
        };
    }
    if clearance < requested {
        tight.retain(|&(_, lim)| lim < requested);
        tight.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        let mut verts = Vec::new();
        let mut seen = HashSet::new();
        for (v, _) in tight {
            if seen.insert(v) {
                verts.push(v);
                if verts.len() >= LOCATION_LIMIT {
                    break;
                }
            }
        }
        let pt = verts.first().map(|&v| mesh.position(v));
        return Feasibility {
            thickness: clearance,
            by_collapse: false,
            elements: verts,
            point: pt,
        };
    }
    Feasibility {
        thickness: requested,
        by_collapse: false,
        elements: Vec::new(),
        point: None,
    }
}

fn band_plan(
    mesh: &EditMesh,
    p: &Plan,
    band: &BTreeSet<i32>,
    thickness: f64,
    taper_map: Option<&HashMap<i32, f64>>,
    pure: bool,
) -> Plan {
    let region: HashSet<i32> = p.region.iter().copied().collect();
    let mut vertex_faces: HashMap<i32, Vec<i32>> = HashMap::new();
    for &f in &p.region {
        for v in mesh.face_vertices(f) {
            vertex_faces.entry(v).or_default().push(f);
        }
    }
    let mut part_of: HashMap<i32, usize> = HashMap::new();
    struct BandPart {
        vertices: Vec<i32>,
        bounding: BTreeMap<i32, Vec<i32>>,
    }
    let mut parts: Vec<BandPart> = Vec::new();
    for &start in band {
        if part_of.contains_key(&start) {
            continue;
        }
        let idx = parts.len();
        let mut bp = BandPart {
            vertices: Vec::new(),
            bounding: BTreeMap::new(),
        };
        let mut seen = HashSet::new();
        let mut queue = vec![start];
        part_of.insert(start, idx);
        while let Some(f) = queue.pop() {
            for v in mesh.face_vertices(f) {
                if !seen.insert(v) {
                    continue;
                }
                bp.vertices.push(v);
                if let Some(fs) = vertex_faces.get(&v) {
                    for &g in fs {
                        if !region.contains(&g) {
                            continue;
                        }
                        if band.contains(&g) {
                            if !part_of.contains_key(&g) {
                                part_of.insert(g, idx);
                                queue.push(g);
                            }
                        } else {
                            bp.bounding.entry(g).or_default().push(v);
                        }
                    }
                }
            }
        }
        bp.vertices.sort_unstable();
        parts.push(bp);
    }

    let mut unit = p.unit.clone();
    let reach = MITER_LIMIT * thickness;
    let mut modified: HashSet<i32> = HashSet::new();
    for bp in &parts {
        let bfaces: Vec<i32> = bp.bounding.keys().copied().collect();
        for &v in &bp.vertices {
            let t = thickness * share_of(taper_map, v);
            if t == 0.0 {
                continue;
            }
            let here = mesh.position(v);
            let near: Vec<(i32, f64)> = bfaces
                .iter()
                .map(|&f| {
                    let mut d = f64::INFINITY;
                    for &b in &bp.bounding[&f] {
                        d = d.min(length(sub(mesh.position(b), here)));
                    }
                    (f, d)
                })
                .collect();
            let mut nearest: Option<(i32, f64)> = None;
            for &c in &near {
                if nearest.map_or(true, |n| c.1 < n.1) {
                    nearest = Some(c);
                }
            }
            let Some(nearest) = nearest else {
                continue;
            };
            let farthest_turn = |from: (i32, f64)| -> (i32, f64, f64) {
                let n0 = p.normals[&from.0];
                let mut best = (from.0, from.1, 0.0);
                for &c in &near {
                    if c.1 > reach {
                        continue;
                    }
                    let n = p.normals[&c.0];
                    let angle = atan2(length(cross(n0, n)), dot(n0, n));
                    if angle > best.2 {
                        best = (c.0, c.1, angle);
                    }
                }
                best
            };
            let second = farthest_turn(nearest);
            let first = farthest_turn((second.0, second.1));
            if !(first.2 > ANGLE_EPSILON) {
                continue;
            }
            let n1 = p.normals[&first.0];
            let n2 = p.normals[&second.0];
            let miter = plane_offset(&[n1, n2], 1.0);
            let size = length(miter);
            if !(size > 0.0) || !size.is_finite() {
                continue;
            }
            let radius = (first.1 + second.1) / first.2;
            let w = if pure {
                0.0
            } else {
                (radius / t - 1.0).clamp(0.0, 1.0)
            };
            let own = p.unit[&v];
            unit.insert(v, add(scale(miter, 1.0 - w), scale(own, w)));
            modified.insert(v);
        }
    }

    let clamped_set: HashSet<i32> = p.mitered.iter().copied().collect();
    let mut mitered = Vec::new();
    for &v in &p.vertices {
        let d = unit[&v];
        let size = length(d);
        if size > MITER_LIMIT {
            unit.insert(v, scale(d, MITER_LIMIT / size));
            mitered.push(v);
        } else if clamped_set.contains(&v) && !modified.contains(&v) {
            mitered.push(v);
        }
    }
    Plan {
        region: p.region.clone(),
        vertices: p.vertices.clone(),
        unit,
        mitered,
        rims: p.rims.clone(),
        normals: p.normals.clone(),
        band: Some(band.iter().copied().collect()),
        sides: None,
    }
}

fn miter_collapse(
    mesh: &EditMesh,
    p: &Plan,
    factors: [f64; 2],
    thickness: f64,
    tolerance: f64,
    taper_map: Option<&HashMap<i32, f64>>,
) -> Option<Plan> {
    let mut band: BTreeSet<i32> =
        collapsed_faces(mesh, p, factors, thickness, tolerance, taper_map, false)
            .into_iter()
            .collect();
    let outer = !collapsed_faces(mesh, p, [factors[0], 0.0], thickness, tolerance, taper_map, false)
        .is_empty();
    let inner = !collapsed_faces(mesh, p, [0.0, factors[1]], thickness, tolerance, taper_map, false)
        .is_empty();
    let one_sided = factors[0] != 0.0 && factors[1] != 0.0 && outer != inner;
    for pure in [false, true] {
        let mut round = 0usize;
        while pure || round < MITER_ROUNDS {
            round += 1;
            let q = band_plan(mesh, p, &band, thickness, taper_map, pure);
            let left = collapsed_faces(mesh, &q, factors, thickness, tolerance, taper_map, pure);
            if left.is_empty() {
                if !one_sided {
                    return Some(q);
                }
                let mut split = q.clone();
                split.sides = Some(if outer {
                    [q.unit.clone(), p.unit.clone()]
                } else {
                    [p.unit.clone(), q.unit.clone()]
                });
                let folds =
                    collapsed_faces(mesh, &split, factors, thickness, tolerance, taper_map, pure);
                return if folds.is_empty() { Some(split) } else { Some(q) };
            }
            let size = band.len();
            band.extend(left);
            if band.len() == size {
                break;
            }
        }
    }
    None
}

// ---- Multi-part Relief --------------------------------------------------------------------

struct ReliefCrossing {
    point: Vec3,
    faces: [i32; 2],
}

struct Relief {
    share: BTreeMap<i32, f64>,
    partner: HashMap<i32, i32>,
    distance: HashMap<i32, f64>,
    least: f64,
    clearance: f64,
    fits: Option<f64>,
    crossing: Option<ReliefCrossing>,
}

fn part_relief(
    mesh: &EditMesh,
    p: &Plan,
    factors: [f64; 2],
    thickness: f64,
    taper_map: Option<&HashMap<i32, f64>>,
    relieve: bool,
) -> Option<Relief> {
    let mut root: HashMap<i32, i32> = p.vertices.iter().map(|&v| (v, v)).collect();
    let find = |root: &mut HashMap<i32, i32>, mut v: i32| -> i32 {
        while root[&v] != v {
            let up = root[&v];
            let top = root[&up];
            root.insert(v, top);
            v = top;
        }
        v
    };
    for &f in &p.region {
        let lp = mesh.face_vertices(f);
        let r0 = find(&mut root, lp[0]);
        for &v in &lp[1..] {
            let r = find(&mut root, v);
            if r != r0 {
                root.insert(r, r0);
            }
        }
    }
    let mut part_of: HashMap<i32, i32> = HashMap::new();
    for &f in &p.region {
        let r = find(&mut root, mesh.face_vertices(f)[0]);
        let entry = part_of.entry(r).or_insert(f);
        *entry = (*entry).min(f);
    }
    if part_of.len() < 2 {
        return None;
    }

    let clearance = thickness * RELIEF_FLOOR;
    let index: HashMap<i32, usize> = p
        .vertices
        .iter()
        .enumerate()
        .map(|(i, &v)| (v, i))
        .collect();
    let n = p.vertices.len();
    let mut base = vec![0.0f64; n * 3];
    let mut unit = vec![0.0f64; n * 6];
    let mut reach = 0.0f64;
    for (i, &v) in p.vertices.iter().enumerate() {
        let pos = mesh.position(v);
        base[i * 3..i * 3 + 3].copy_from_slice(&pos);
        for side in 0..2 {
            let d = p.side_unit(side, v);
            unit[(2 * i + side) * 3..(2 * i + side) * 3 + 3].copy_from_slice(&d);
            reach = reach.max(length(d));
        }
    }
    let corner = |v: i32, side: usize| -> usize { 2 * index[&v] + side };
    let moving = [factors[0] != 0.0, factors[1] != 0.0];

    struct WallTri {
        corners: [usize; 3],
        part: i32,
        wall: bool,
        source: usize,
    }
    let mut triangles: Vec<WallTri> = Vec::new();
    let mut ears_of: HashMap<i32, Vec<usize>> = HashMap::new();
    for &f in &p.region {
        let lp = mesh.face_vertices(f);
        let part = part_of[&find(&mut root, lp[0])];
        let pts: Vec<Vec3> = lp.iter().map(|&v| mesh.position(v)).collect();
        let ears = triangulate_loop(&pts).unwrap_or_default();
        let first = triangles.len();
        for side in 0..2 {
            for (ei, chunk) in ears.chunks_exact(3).enumerate() {
                triangles.push(WallTri {
                    corners: [
                        corner(lp[chunk[0]], side),
                        corner(lp[chunk[1]], side),
                        corner(lp[chunk[2]], side),
                    ],
                    part,
                    wall: side == 1,
                    source: first + ei,
                });
            }
        }
        ears_of.insert(f, (0..ears.len() / 3).map(|i| first + i).collect());
    }
    if taper_map.is_none() {
        for &h in &p.rims {
            let a = mesh.h_vert[h as usize];
            let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
            let part = part_of[&find(&mut root, a)];
            let ears = ears_of
                .get(&mesh.h_face[h as usize])
                .map_or(&[][..], Vec::as_slice);
            let ca0 = corner(a, 0);
            let cb0 = corner(b, 0);
            let Some(&source) = ears.iter().find(|&&t| {
                let cs = triangles[t].corners;
                cs.contains(&ca0) && cs.contains(&cb0)
            }) else {
                continue;
            };
            let a1 = corner(a, 1);
            let b1 = corner(b, 1);
            triangles.push(WallTri {
                corners: [cb0, ca0, a1],
                part,
                wall: true,
                source,
            });
            triangles.push(WallTri {
                corners: [cb0, a1, b1],
                part,
                wall: true,
                source,
            });
        }
    }

    let mut relief_map: BTreeMap<i32, f64> = BTreeMap::new();
    let at_pt = |c: usize,
                 rel: &BTreeMap<i32, f64>,
                 ov: Option<&BTreeMap<i32, f64>>|
     -> Vec3 {
        let i = c >> 1;
        let side = c & 1;
        let v = p.vertices[i];
        let k = factors[side] * thickness;
        let s = share_of(taper_map, v).min(
            ov.and_then(|m| m.get(&v).copied())
                .or_else(|| rel.get(&v).copied())
                .unwrap_or(1.0),
        );
        let t = k * s;
        [
            base[i * 3] + unit[c * 3] * t,
            base[i * 3 + 1] + unit[c * 3 + 1] * t,
            base[i * 3 + 2] + unit[c * 3 + 2] * t,
        ]
    };
    let flat_pt = |c: usize| -> Vec3 {
        let i = c >> 1;
        [base[i * 3], base[i * 3 + 1], base[i * 3 + 2]]
    };

    let mut grid_pts = vec![0.0f64; n * 6];
    for c in 0..2 * n {
        let q = at_pt(c, &relief_map, None);
        grid_pts[c * 3..c * 3 + 3].copy_from_slice(&q);
    }
    let grid_corners: Vec<i32> = triangles
        .iter()
        .flat_map(|t| t.corners.iter().map(|&c| c as i32))
        .collect();
    let mut grid = PrimitiveGrid::new(grid_pts, grid_corners, None);
    let radii: Vec<(Vec3, f64)> = triangles
        .iter()
        .map(|t| {
            let p0 = at_pt(t.corners[0], &relief_map, None);
            let p1 = at_pt(t.corners[1], &relief_map, None);
            let p2 = at_pt(t.corners[2], &relief_map, None);
            let mid = scale(add(add(p0, p1), p2), 1.0 / 3.0);
            let r = length(sub(p0, mid))
                .max(length(sub(p1, mid)))
                .max(length(sub(p2, mid)));
            (mid, r)
        })
        .collect();

    let slack = 2.0 * reach * thickness * factors[0].abs().max(factors[1].abs());
    let mut pairs: Vec<(usize, usize, f64)> = Vec::new();
    let mut near = false;
    for (i, t) in triangles.iter().enumerate() {
        if !t.wall {
            continue;
        }
        let (mid, r) = radii[i];
        let cand = grid.near(mid, r + clearance + slack);
        for j in cand {
            let u = &triangles[j];
            if u.part == t.part || (u.wall && j < i) {
                continue;
            }
            let ti = [
                at_pt(t.corners[0], &relief_map, None),
                at_pt(t.corners[1], &relief_map, None),
                at_pt(t.corners[2], &relief_map, None),
            ];
            let tj = [
                at_pt(u.corners[0], &relief_map, None),
                at_pt(u.corners[1], &relief_map, None),
                at_pt(u.corners[2], &relief_map, None),
            ];
            let now = triangle_distance(&ti, &tj);
            if now >= clearance + slack {
                continue;
            }
            let si = &triangles[t.source];
            let sj = &triangles[u.source];
            let outer = triangle_distance(
                &[
                    flat_pt(si.corners[0]),
                    flat_pt(si.corners[1]),
                    flat_pt(si.corners[2]),
                ],
                &[
                    flat_pt(sj.corners[0]),
                    flat_pt(sj.corners[1]),
                    flat_pt(sj.corners[2]),
                ],
            );
            if outer <= CONTACT * thickness {
                continue;
            }
            let keep = if outer < clearance {
                outer * 0.5
            } else {
                clearance
            };
            pairs.push((i, j, keep));
            if now < keep {
                near = true;
            }
        }
    }
    if !near {
        return None;
    }

    let movable = |t_idx: usize| -> Vec<i32> {
        let mut out = Vec::new();
        for &c in &triangles[t_idx].corners {
            let v = p.vertices[c >> 1];
            if moving[c & 1] && share_of(taper_map, v) > 0.0 {
                out.push(v);
            }
        }
        out
    };
    let mut touching: HashMap<i32, Vec<usize>> = HashMap::new();
    for (pi, &(a, b, _)) in pairs.iter().enumerate() {
        let mut vs = BTreeSet::new();
        vs.extend(movable(a));
        vs.extend(movable(b));
        for v in vs {
            touching.entry(v).or_default().push(pi);
        }
    }

    let gap_of = |pair: (usize, usize, f64),
                  rel: &BTreeMap<i32, f64>,
                  ov: Option<&BTreeMap<i32, f64>>|
     -> f64 {
        let ta = &triangles[pair.0];
        let tb = &triangles[pair.1];
        let pa = [
            at_pt(ta.corners[0], rel, ov),
            at_pt(ta.corners[1], rel, ov),
            at_pt(ta.corners[2], rel, ov),
        ];
        let pb = [
            at_pt(tb.corners[0], rel, ov),
            at_pt(tb.corners[1], rel, ov),
            at_pt(tb.corners[2], rel, ov),
        ];
        triangle_distance(&pa, &pb)
    };

    let clear_list = |indices: &[usize],
                      rel: &BTreeMap<i32, f64>,
                      ov: Option<&BTreeMap<i32, f64>>,
                      sc: f64|
     -> bool {
        for &pi in indices {
            let pair = pairs[pi];
            if gap_of(pair, rel, ov) < pair.2.min(clearance * sc) {
                return false;
            }
        }
        true
    };

    let find_crossing = |rel: &BTreeMap<i32, f64>| -> Option<ReliefCrossing> {
        for &pair in &pairs {
            if gap_of(pair, rel, None) > 0.0 {
                continue;
            }
            let ta = &triangles[pair.0];
            let tb = &triangles[pair.1];
            let a = [
                at_pt(ta.corners[0], rel, None),
                at_pt(ta.corners[1], rel, None),
                at_pt(ta.corners[2], rel, None),
            ];
            let b = [
                at_pt(tb.corners[0], rel, None),
                at_pt(tb.corners[1], rel, None),
                at_pt(tb.corners[2], rel, None),
            ];
            let mut point = a[0];
            let mut best = f64::INFINITY;
            for (from, to) in [(&a, &b), (&b, &a)] {
                for &q in from {
                    let d = point_triangle_distance(q, to);
                    if d < best {
                        best = d;
                        point = q;
                    }
                }
            }
            return Some(ReliefCrossing {
                point,
                faces: [ta.part, tb.part],
            });
        }
        None
    };

    let mut partner: HashMap<i32, i32> = HashMap::new();
    let mut distance: HashMap<i32, f64> = HashMap::new();
    let mut flagged: BTreeSet<i32> = BTreeSet::new();
    let mut flag_pairs = |rel: &BTreeMap<i32, f64>, flagged: &mut BTreeSet<i32>| -> usize {
        let mut added = 0usize;
        for &pair in &pairs {
            let d = gap_of(pair, rel, None);
            if d >= pair.2 {
                continue;
            }
            for (t, other) in [(pair.0, pair.1), (pair.1, pair.0)] {
                for v in movable(t) {
                    partner.entry(v).or_insert(triangles[other].part);
                    let de = distance.entry(v).or_insert(d);
                    *de = (*de).min(d);
                    if flagged.insert(v) {
                        added += 1;
                    }
                }
            }
        }
        added
    };

    let all_pair_indices: Vec<usize> = (0..pairs.len()).collect();
    let fitting = |rel: &BTreeMap<i32, f64>, flagged: &BTreeSet<i32>| -> f64 {
        let mut lo = 0.0;
        let mut hi = 1.0;
        for _ in 0..RELIEF_STEPS {
            let mid = (lo + hi) * 0.5;
            let mut shares: BTreeMap<i32, f64> = p.vertices.iter().map(|&v| (v, mid)).collect();
            for &v in flagged {
                shares.insert(v, mid * RELIEF_FLOOR);
            }
            if clear_list(&all_pair_indices, rel, Some(&shares), mid) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        lo
    };

    flag_pairs(&relief_map, &mut flagged);
    if !relieve {
        let crossed = find_crossing(&relief_map);
        return Some(Relief {
            share: BTreeMap::new(),
            partner,
            distance,
            least: 1.0,
            clearance,
            fits: None,
            crossing: crossed,
        });
    }

    let lowered = |rel: &BTreeMap<i32, f64>, fl: &BTreeSet<i32>, s: f64| -> BTreeMap<i32, f64> {
        let mut map = rel.clone();
        for &v in fl {
            let cur = map.get(&v).copied().unwrap_or(1.0);
            map.insert(v, cur.min(s));
        }
        map
    };

    for round in 0..=RELIEF_ROUNDS {
        if flagged.is_empty() || round == RELIEF_ROUNDS {
            let sh = lowered(&relief_map, &flagged, 0.0);
            let f = fitting(&relief_map, &flagged);
            return Some(Relief {
                share: sh,
                partner,
                distance,
                least: 0.0,
                clearance,
                fits: Some(f),
                crossing: None,
            });
        }
        let mut local_set: BTreeSet<usize> = BTreeSet::new();
        for &v in &flagged {
            if let Some(list) = touching.get(&v) {
                local_set.extend(list.iter().copied());
            }
        }
        let local: Vec<usize> = local_set.into_iter().collect();
        let mut lo = 0.0;
        let mut hi = 1.0;
        for _ in 0..RELIEF_STEPS {
            let mid = (lo + hi) * 0.5;
            let ov = lowered(&relief_map, &flagged, mid);
            if clear_list(&local, &relief_map, Some(&ov), 1.0) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        relief_map = lowered(&relief_map, &flagged, lo);
        if flag_pairs(&relief_map, &mut flagged) == 0 {
            break;
        }
    }

    let rel_keys: Vec<i32> = relief_map.keys().copied().collect();
    for v in rel_keys {
        let local = touching.get(&v).map_or(&[][..], Vec::as_slice);
        let mut lo = relief_map[&v];
        let mut ov = BTreeMap::new();
        ov.insert(v, 1.0);
        if clear_list(local, &relief_map, Some(&ov), 1.0) {
            relief_map.remove(&v);
            continue;
        }
        let mut hi = 1.0;
        for _ in 0..RELIEF_STEPS {
            let mid = (lo + hi) * 0.5;
            ov.insert(v, mid);
            if clear_list(local, &relief_map, Some(&ov), 1.0) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        relief_map.insert(v, lo);
    }

    let least = relief_map.values().copied().fold(1.0, f64::min);
    let crossed = find_crossing(&relief_map);
    let fits = if least < RELIEF_FLOOR {
        Some(fitting(&relief_map, &flagged))
    } else {
        None
    };
    Some(Relief {
        share: relief_map,
        partner,
        distance,
        least,
        clearance,
        fits,
        crossing: crossed,
    })
}

// ---- Flange helpers -----------------------------------------------------------------------

#[derive(Clone, Copy)]
struct RimEdge {
    a: i32,
    b: i32,
    face: i32,
}

fn fold_into(mesh: &EditMesh, a: i32, b: i32, face: i32) -> Vec3 {
    let side = normalize(cross(
        face_normal(mesh, face),
        sub(mesh.position(b), mesh.position(a)),
    ));
    if dot(side, sub(face_centroid(mesh, face), mesh.position(a))) < 0.0 {
        scale(side, -1.0)
    } else {
        side
    }
}

fn unfoldable_corners(
    mesh: &EditMesh,
    rim_edges: &[RimEdge],
    flanged: &HashSet<(i32, i32)>,
) -> Vec<i32> {
    let rim_from: HashMap<i32, RimEdge> = rim_edges.iter().map(|&e| (e.a, e)).collect();
    let rim_to: HashMap<i32, RimEdge> = rim_edges.iter().map(|&e| (e.b, e)).collect();
    let mut ends = Vec::new();
    for &RimEdge { a, b, face } in rim_edges {
        if !flanged.contains(&(a, b)) {
            continue;
        }
        let into = fold_into(mesh, a, b, face);
        let before = rim_to.get(&a).copied();
        let after = rim_from.get(&b).copied();
        if let Some(bef) = before {
            if flanged.contains(&(bef.a, bef.b))
                && dot(face_normal(mesh, bef.face), face_normal(mesh, face)) < 0.0
                && dot(fold_into(mesh, bef.a, bef.b, bef.face), into) < 0.9
            {
                ends.push(a);
            }
        }
        let p_a = before.and_then(|bef| (!flanged.contains(&(bef.a, bef.b))).then_some(bef.a));
        let p_b = after.and_then(|aft| (!flanged.contains(&(aft.a, aft.b))).then_some(aft.b));
        for (v, plain) in [(a, p_a), (b, p_b)] {
            if let Some(pl) = plain {
                let away = normalize(sub(mesh.position(pl), mesh.position(v)));
                if dot(away, into) < -0.3 {
                    ends.push(v);
                }
            }
        }
    }
    ends.sort_unstable();
    ends
}

fn fold_inset(
    mesh: &EditMesh,
    rim_edges: &[RimEdge],
    flanged: &HashSet<(i32, i32)>,
    thickness: f64,
) -> HashMap<i32, Vec3> {
    let mut across: HashMap<i32, Vec<Vec3>> = HashMap::new();
    for &RimEdge { a, b, face } in rim_edges {
        if !flanged.contains(&(a, b)) {
            continue;
        }
        let into = fold_into(mesh, a, b, face);
        across.entry(a).or_default().push(into);
        across.entry(b).or_default().push(into);
    }
    let mut inset = HashMap::new();
    for (v, dirs) in across {
        if dirs.len() == 1 {
            inset.insert(v, scale(dirs[0], thickness));
        } else if dirs.len() >= 2 {
            let n1 = dirs[0];
            let n2 = dirs[1];
            let sum = add(n1, n2);
            let denom = (1.0 + dot(n1, n2)).max(length(sum) / 4.0);
            inset.insert(v, scale(sum, thickness / denom));
        }
    }
    inset
}

fn narrowest_fold(
    mesh: &EditMesh,
    region: &[i32],
    inset: &HashMap<i32, Vec3>,
    tolerance: f64,
) -> Option<(f64, Vec3, usize)> {
    let mut worst: Option<(f64, Vec3)> = None;
    let mut count = 0usize;
    for &f in region {
        let lp = mesh.face_vertices(f);
        let nrm = face_normal(mesh, f);
        for &v in &lp {
            let Some(&w) = inset.get(&v) else {
                continue;
            };
            let from = mesh.position(v);
            let to = add(from, w);
            for k in 0..lp.len() {
                let q1 = lp[k];
                let q2 = lp[(k + 1) % lp.len()];
                if q1 == v || q2 == v {
                    continue;
                }
                let a = mesh.position(q1);
                let edge = sub(mesh.position(q2), a);
                let elen = length(edge);
                let side = |x: Vec3| dot(cross(edge, sub(x, a)), nrm) / elen;
                let width = side(from);
                let s_to = side(to);
                let same_sign = (s_to > 0.0 && width > 0.0)
                    || (s_to < 0.0 && width < 0.0)
                    || (s_to == 0.0 && width == 0.0);
                if same_sign && s_to.abs() > tolerance {
                    continue;
                }
                count += 1;
                if worst.map_or(true, |ww| width.abs() < ww.0) {
                    worst = Some((width.abs(), from));
                }
            }
        }
    }
    worst.map(|(w, pt)| (w, pt, count))
}

fn fold_distance_fn(mesh: &EditMesh, folds: &[RimEdge]) -> impl Fn(Vec3) -> f64 {
    let segs: Vec<(Vec3, Vec3)> = folds
        .iter()
        .map(|e| (mesh.position(e.a), mesh.position(e.b)))
        .collect();
    move |q: Vec3| -> f64 {
        let mut best = f64::INFINITY;
        for &(a, b) in &segs {
            let ab = sub(b, a);
            let t = (dot(sub(q, a), ab) / dot(ab, ab).max(1e-30)).clamp(0.0, 1.0);
            best = best.min(length(sub(q, add(a, scale(ab, t)))));
        }
        best
    }
}

fn connected_faces(mesh: &EditMesh, region: &[i32], seeds: &[i32]) -> Vec<i32> {
    let inside: HashSet<i32> = region.iter().copied().collect();
    let mut seen: HashSet<i32> = seeds.iter().copied().collect();
    let mut queue: Vec<i32> = seeds.to_vec();
    while let Some(f) = queue.pop() {
        for h in mesh.face_halves(f) {
            let g = mesh.h_face[(h ^ 1) as usize];
            if g != NONE && inside.contains(&g) && seen.insert(g) {
                queue.push(g);
            }
        }
    }
    seen.into_iter().collect()
}

fn vertex_fan(mesh: &EditMesh, start: i32) -> (Vec<i32>, bool) {
    let mut from = start;
    while mesh.h_face[(from ^ 1) as usize] != NONE {
        from = mesh.h_next[(from ^ 1) as usize];
        if from == start {
            break;
        }
    }
    let closed = mesh.h_face[(from ^ 1) as usize] != NONE;
    let mut faces = Vec::new();
    let mut h = from;
    loop {
        faces.push(mesh.h_face[h as usize]);
        let next = mesh.h_prev[h as usize] ^ 1;
        if mesh.h_face[next as usize] == NONE || next == from {
            break;
        }
        h = next;
    }
    (faces, closed)
}

fn close_pinches(mesh: &EditMesh, region: &HashSet<i32>, band: &mut BTreeSet<i32>) {
    let mut out_of: HashMap<i32, i32> = HashMap::new();
    for f in mesh.faces() {
        for h in mesh.face_halves(f) {
            out_of.insert(mesh.h_vert[h as usize], h);
        }
    }
    loop {
        let mut changed = false;
        let mut verts: BTreeSet<i32> = BTreeSet::new();
        for &f in band.iter() {
            for v in mesh.face_vertices(f) {
                verts.insert(v);
            }
        }
        for v in verts {
            let Some(&start) = out_of.get(&v) else {
                continue;
            };
            let (faces, closed) = vertex_fan(mesh, start);
            let Some(first) = faces.iter().position(|f| band.contains(f)) else {
                continue;
            };
            let order: Vec<i32> = if closed {
                let mut o = Vec::with_capacity(faces.len());
                o.extend_from_slice(&faces[first..]);
                o.extend_from_slice(&faces[..first]);
                o
            } else {
                faces
            };
            let mut gaps: Vec<Vec<i32>> = Vec::new();
            let mut current: Vec<i32> = Vec::new();
            let mut seen = false;
            for f in order {
                if !band.contains(&f) {
                    current.push(f);
                    continue;
                }
                if seen && !current.is_empty() {
                    gaps.push(std::mem::take(&mut current));
                }
                seen = true;
                current.clear();
            }
            if closed && !current.is_empty() {
                gaps.push(current);
            }
            if gaps.len() < if closed { 2 } else { 1 } {
                continue;
            }
            let largest_idx = if closed {
                let mut best_i = 0usize;
                for i in 1..gaps.len() {
                    if gaps[i].len() > gaps[best_i].len() {
                        best_i = i;
                    }
                }
                Some(best_i)
            } else {
                None
            };
            for (gi, gap) in gaps.iter().enumerate() {
                if Some(gi) == largest_idx || !gap.iter().all(|f| region.contains(f)) {
                    continue;
                }
                for &f in gap {
                    band.insert(f);
                }
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
}

fn flange_band(
    mesh: &EditMesh,
    p: &Plan,
    rim_edges: &[RimEdge],
    flanged: &HashSet<(i32, i32)>,
    reach: f64,
    tolerance: f64,
) -> Vec<i32> {
    let folds: Vec<RimEdge> = rim_edges
        .iter()
        .copied()
        .filter(|e| flanged.contains(&(e.a, e.b)))
        .collect();
    let dist = fold_distance_fn(mesh, &folds);
    let region: HashSet<i32> = p.region.iter().copied().collect();
    let mut band: BTreeSet<i32> = folds.iter().map(|e| e.face).collect();
    let mut queue: VecDeque<i32> = band.iter().copied().collect();
    while let Some(f) = queue.pop_front() {
        for h in mesh.face_halves(f) {
            let g = mesh.h_face[(h ^ 1) as usize];
            if g == NONE || !region.contains(&g) || band.contains(&g) {
                continue;
            }
            if mesh
                .face_vertices(g)
                .into_iter()
                .all(|v| dist(mesh.position(v)) <= reach + tolerance)
            {
                band.insert(g);
                queue.push_back(g);
            }
        }
    }
    close_pinches(mesh, &region, &mut band);
    band.into_iter().collect()
}

fn untwist(
    mesh: &mut EditMesh,
    faces: &[i32],
    marked: &HashSet<i32>,
    tolerance: f64,
) -> Result<Vec<i32>, BevelError> {
    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    for &g in faces {
        let halves = mesh.face_halves(g);
        let lp: Vec<i32> = halves.iter().map(|&h| mesh.h_vert[h as usize]).collect();
        if lp.len() == 3 || !lp.iter().any(|v| marked.contains(v)) {
            continue;
        }
        let pts: Vec<Vec3> = lp.iter().map(|&v| mesh.position(v)).collect();
        let nrm = normalize(newell(&pts));
        let origin = pts[0];
        if pts
            .iter()
            .all(|&q| dot(sub(q, origin), nrm).abs() <= tolerance * 10.0)
        {
            continue;
        }
        let Some(indices) = triangulate_loop(&pts) else {
            continue;
        };
        let corners: Vec<CornerSource> = halves
            .iter()
            .map(|&h| CornerSource::from_corner(mesh.h_vert[h as usize], h))
            .collect();
        let loops: Vec<Vec<CornerSource>> = indices
            .chunks_exact(3)
            .map(|c| {
                vec![
                    corners[c[0]].clone(),
                    corners[c[1]].clone(),
                    corners[c[2]].clone(),
                ]
            })
            .collect();
        rewrites.push(FaceRewrite { face: g, loops });
    }
    if rewrites.is_empty() {
        return Ok(faces.to_vec());
    }
    let replaced: HashSet<i32> = rewrites.iter().map(|r| r.face).collect();
    let rewritten = rewrite_faces(mesh, &rewrites).map_err(BevelError::from_kernel)?;
    let mut out: Vec<i32> = faces
        .iter()
        .copied()
        .filter(|g| !replaced.contains(g))
        .collect();
    out.extend(rewritten.into_iter().flatten());
    Ok(out)
}

/// Full-contract `shell_full` matching `shell.ts`.
pub fn shell_full(
    mesh: &mut EditMesh,
    faces: &[i32],
    open: &[i32],
    opts: &ShellFullOptions,
) -> Result<ShellFullReport, BevelError> {
    if !opts.thickness.is_finite() || opts.thickness <= 0.0 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "thickness is finite and greater than 0".to_string(),
            detail_json: format!("{{\"thickness\":{}}}", fmt_f64(opts.thickness)),
            hint: Some("pass a finite positive shell thickness (thickness > 0)".to_string()),
        });
    }
    for fl in &opts.folds {
        if !fl.reach.is_finite() || fl.reach <= 0.0 {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "flange.reach is finite and greater than 0".to_string(),
                detail_json: format!("{{\"reach\":{}}}", fmt_f64(fl.reach)),
                hint: None,
            });
        }
        if !fl.depth.is_finite() || fl.depth <= opts.thickness {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "flange.depth is finite and more than the thickness".to_string(),
                detail_json: format!(
                    "{{\"depth\":{},\"thickness\":{}}}",
                    fmt_f64(fl.depth),
                    fmt_f64(opts.thickness)
                ),
                hint: None,
            });
        }
        if !fl.radius.is_finite() || fl.radius < 0.0 {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "flange.radius is a finite number >= 0".to_string(),
                detail_json: format!("{{\"radius\":{}}}", fmt_f64(fl.radius)),
                hint: None,
            });
        }
        if !fl.round.is_finite() || fl.round < 0.0 {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "flange.round is a finite number >= 0".to_string(),
                detail_json: format!("{{\"round\":{}}}", fmt_f64(fl.round)),
                hint: None,
            });
        }
        if fl.radius > 0.0 && fl.round > 0.0 {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "a flange has a fold radius or a skin round, not both".to_string(),
                detail_json: format!(
                    "{{\"radius\":{},\"round\":{}}}",
                    fmt_f64(fl.radius),
                    fmt_f64(fl.round)
                ),
                hint: Some(
                    "a rounded fold already rounds the skin edge with radius + thickness"
                        .to_string(),
                ),
            });
        }
    }
    if let Some(taper) = opts.taper {
        if !taper.is_finite() || taper <= 0.0 {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "taper is finite and greater than 0".to_string(),
                detail_json: format!("{{\"taper\":{}}}", fmt_f64(taper)),
                hint: None,
            });
        }
        if !opts.folds.is_empty() {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "a shell has a taper or a flange, not both".to_string(),
                detail_json: format!("{{\"taper\":{}}}", fmt_f64(taper)),
                hint: None,
            });
        }
    }

    let factors = opts.direction.factors();
    if faces.len() == mesh.face_count() && crate::mesh::geom::is_closed(mesh) && !faces.is_empty() {
        let fv = mesh.face_vertices(faces[0]);
        if !fv.is_empty() {
            let pivot = mesh.position(fv[0]);
            let vol = crate::mesh::geom::faces_volume_about(mesh, faces.iter().copied(), pivot);
            if vol <= 0.0 {
                return Err(BevelError {
                    code: "model-precondition",
                    message: "the solid encloses a positive volume (outward-facing)".to_string(),
                    detail_json: format!("{{\"volume\":{}}}", fmt_f64(vol)),
                    hint: Some("orient the solid outward before shelling".to_string()),
                });
            }
        }
    }
    for fl in &opts.folds {
        if fl.radius == 0.0 {
            continue;
        }
        let gap = fl.depth - (1.0 - factors[0]) * opts.thickness;
        let max_radius = gap * 0.5 - (FOLD_WALL * 0.5) * (gap + 2.0 * opts.thickness);
        if fl.radius > max_radius || fl.reach <= fl.radius + opts.thickness {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: format!(
                    "flange.radius fits the fold (at most {max_radius}) and reach is more than radius + thickness"
                ),
                detail_json: format!(
                    "{{\"radius\":{},\"maxRadius\":{},\"reach\":{},\"thickness\":{}}}",
                    fmt_f64(fl.radius),
                    fmt_f64(max_radius),
                    fmt_f64(fl.reach),
                    fmt_f64(opts.thickness)
                ),
                hint: Some(
                    "reduce flange.radius to at most detail.maxRadius, or deepen the flange (depth) or lengthen it (reach)".to_string(),
                ),
            });
        }
    }

    let backup_before_poke = mesh.clone();
    let region_faces = if opts.taper.is_some() {
        match poke_edge_faces(mesh, faces, open) {
            Ok(v) => v,
            Err(e) => {
                *mesh = backup_before_poke;
                return Err(e);
            }
        }
    } else {
        faces.to_vec()
    };

    let mut p = match build_plan(mesh, &region_faces, open) {
        Ok(pl) => pl,
        Err(e) => {
            *mesh = backup_before_poke;
            return Err(e);
        }
    };
    let taper_map = if let Some(taper) = opts.taper {
        match taper_share(mesh, &p, taper) {
            Ok(m) => Some(m),
            Err(e) => {
                *mesh = backup_before_poke;
                return Err(e);
            }
        }
    } else {
        None
    };

    let mut limit = feasible_thickness(
        mesh,
        &p,
        factors,
        opts.thickness,
        opts.tolerance,
        open,
        taper_map.as_ref(),
    );
    if limit.by_collapse && limit.thickness < opts.thickness {
        if let Some(banded) = miter_collapse(
            mesh,
            &p,
            factors,
            opts.thickness,
            opts.tolerance,
            taper_map.as_ref(),
        ) {
            let fits = feasible_thickness(
                mesh,
                &banded,
                factors,
                opts.thickness,
                opts.tolerance,
                open,
                taper_map.as_ref(),
            );
            if fits.thickness >= opts.thickness {
                p = banded;
                limit = fits;
            }
        }
    }

    let mut diagnostics: Vec<ShellDiagnostic> = Vec::new();
    let mut applied = opts.thickness;
    let mut clamped = false;
    let mut limited_by: Option<&'static str> = None;
    let mut max_thickness: Option<f64> = None;
    if limit.thickness < opts.thickness {
        let by_str = if limit.by_collapse { "collapse" } else { "clearance" };
        let elem_key = if limit.by_collapse { "faces" } else { "vertices" };
        let pt_part = limit
            .point
            .map(|pt| format!(",\"point\":{}", fmt_vec3(pt)))
            .unwrap_or_default();
        if !opts.clamp {
            *mesh = backup_before_poke;
            return Err(BevelError {
                code: "model-precondition",
                message: format!(
                    "the thickness fits the local feature size (at most {})",
                    limit.thickness
                ),
                detail_json: format!(
                    "{{\"thickness\":{},\"maxThickness\":{},\"limitedBy\":\"{by_str}\",\"{elem_key}\":{}{pt_part}}}",
                    fmt_f64(opts.thickness),
                    fmt_f64(limit.thickness),
                    fmt_i32_list(&limit.elements)
                ),
                hint: Some(if !limit.by_collapse {
                    "opposite walls would meet: reduce thickness to at most detail.maxThickness, or pass clamp: true".to_string()
                } else {
                    "a small face would collapse or invert: reduce thickness to at most detail.maxThickness, remove the small feature, or pass clamp: true".to_string()
                }),
            });
        }
        applied = limit.thickness * CLAMP_MARGIN;
        clamped = true;
        limited_by = Some(by_str);
        max_thickness = Some(limit.thickness);
        diagnostics.push(ShellDiagnostic {
            severity: "warn",
            message: format!(
                "thickness {} exceeds the local feature size; shelled with {}",
                opts.thickness, applied
            ),
            detail_json: format!(
                "{{\"thickness\":{},\"maxThickness\":{},\"limitedBy\":\"{by_str}\",\"{elem_key}\":{}{pt_part},\"applied\":{}}}",
                fmt_f64(opts.thickness),
                fmt_f64(limit.thickness),
                fmt_i32_list(&limit.elements),
                fmt_f64(applied)
            ),
        });
    }
    if let Some(band) = &p.band {
        diagnostics.push(ShellDiagnostic {
            severity: "info",
            message: format!(
                "{} face(s) of a band tighter than the thickness took the miter of their bounding planes",
                band.len()
            ),
            detail_json: format!(
                "{{\"faces\":{},\"count\":{}}}",
                fmt_i32_list(&band[..band.len().min(LOCATION_LIMIT)]),
                band.len()
            ),
        });
    }
    if !p.mitered.is_empty() {
        diagnostics.push(ShellDiagnostic {
            severity: "warn",
            message: format!(
                "{} vertex displacement(s) clamped at the miter limit of {} x thickness",
                p.mitered.len(),
                MITER_LIMIT
            ),
            detail_json: format!(
                "{{\"vertices\":{},\"count\":{}}}",
                fmt_i32_list(&p.mitered[..p.mitered.len().min(LOCATION_LIMIT)]),
                p.mitered.len()
            ),
        });
    }
    if !opts.folds.is_empty() && applied != opts.thickness {
        *mesh = backup_before_poke;
        return Err(BevelError {
            code: "model-precondition",
            message: "a flanged shell keeps its thickness (no clamp)".to_string(),
            detail_json: format!(
                "{{\"thickness\":{},\"applied\":{}}}",
                fmt_f64(opts.thickness),
                fmt_f64(applied)
            ),
            hint: Some("reduce the thickness so it fits, or shell without a flange".to_string()),
        });
    }

    let relieve = opts.clamp && opts.direction == ShellDirection::In;
    let relief = if opts.folds.is_empty() {
        part_relief(mesh, &p, factors, applied, taper_map.as_ref(), relieve)
    } else {
        None
    };
    if let Some(rel) = &relief {
        if rel.least < RELIEF_FLOOR {
            let mut sorted: Vec<(i32, f64)> = rel.share.iter().map(|(&v, &s)| (v, s)).collect();
            sorted.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
            let verts: Vec<i32> = sorted.into_iter().take(LOCATION_LIMIT).map(|(v, _)| v).collect();
            let first = verts[0];
            let max_thickness = applied * rel.fits.unwrap_or(rel.least);
            let partner_json = rel
                .partner
                .get(&first)
                .map(|p| format!(",\"partner\":{p}"))
                .unwrap_or_default();
            *mesh = backup_before_poke;
            return Err(BevelError {
                code: "model-precondition",
                message: format!(
                    "the thickness fits the local feature size (at most {max_thickness})"
                ),
                detail_json: format!(
                    "{{\"thickness\":{},\"maxThickness\":{},\"limitedBy\":\"clearance\",\"vertices\":{},\"point\":{}{partner_json},\"clearance\":{}}}",
                    fmt_f64(opts.thickness),
                    fmt_f64(max_thickness),
                    fmt_i32_list(&verts),
                    fmt_vec3(mesh.position(first)),
                    fmt_f64(rel.clearance)
                ),
                hint: Some(
                    "another part's wall comes within a third of the thickness near detail.point even with the walls relieved to a third: widen the gap there or reduce thickness".to_string(),
                ),
            });
        }
        if let Some(cr) = &rel.crossing {
            let parts_json: Vec<String> = cr
                .faces
                .iter()
                .map(|&f| {
                    let lbl_idx = mesh.f_label[f as usize] as usize;
                    let lbl = mesh.label_names.get(lbl_idx).map_or("", String::as_str);
                    format!("{{\"face\":{f},\"label\":{}}}", json_escape(lbl))
                })
                .collect();
            *mesh = backup_before_poke;
            return Err(BevelError {
                code: "model-precondition",
                message: "the walls of one part stay clear of another part's walls".to_string(),
                detail_json: format!(
                    "{{\"thickness\":{},\"limitedBy\":\"clearance\",\"point\":{},\"parts\":[{}],\"clearance\":{}}}",
                    fmt_f64(opts.thickness),
                    fmt_vec3(cr.point),
                    parts_json.join(","),
                    fmt_f64(rel.clearance)
                ),
                hint: Some(if relieve {
                    "the relieved walls still cross near detail.point: widen the gap there or reduce thickness".to_string()
                } else {
                    "the planned walls of detail.parts cross near detail.point: clamp: true (direction 'in') or less thickness here".to_string()
                }),
            });
        }
    }

    let before = mesh.clone();
    match build_shell(
        mesh,
        &before,
        &p,
        open,
        factors,
        applied,
        opts.label,
        opts.tolerance,
        &mut diagnostics,
        &opts.folds,
        taper_map.as_ref(),
        relief.as_ref(),
    ) {
        Ok(mut rep) => {
            rep.requested_thickness = opts.thickness;
            rep.applied_thickness = applied;
            rep.clamped = clamped;
            rep.limited_by = limited_by;
            rep.max_thickness = max_thickness;
            Ok(rep)
        }
        Err(e) => {
            *mesh = backup_before_poke;
            Err(e)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn build_shell(
    mesh: &mut EditMesh,
    before: &EditMesh,
    p: &Plan,
    open: &[i32],
    factors: [f64; 2],
    thickness: f64,
    label: i32,
    tolerance: f64,
    diagnostics: &mut Vec<ShellDiagnostic>,
    folds: &[ShellFoldSpec],
    taper_map: Option<&HashMap<i32, f64>>,
    relief: Option<&Relief>,
) -> Result<ShellFullReport, BevelError> {
    let eff_share = |v: i32| -> f64 {
        let base_s = share_of(taper_map, v);
        match relief {
            Some(r) if !r.share.is_empty() => base_s.min(r.share.get(&v).copied().unwrap_or(1.0)),
            _ => base_s,
        }
    };
    let [outer_factor, inner_factor] = factors;
    let rim_edges: Vec<RimEdge> = p
        .rims
        .iter()
        .map(|&h| RimEdge {
            a: mesh.h_vert[h as usize],
            b: mesh.h_vert[mesh.h_next[h as usize] as usize],
            face: mesh.h_face[h as usize],
        })
        .collect();

    let mut fold_of: HashMap<(i32, i32), usize> = HashMap::new();
    let mut twice: Vec<i32> = Vec::new();
    for &e in &rim_edges {
        for (i, fl) in folds.iter().enumerate() {
            if let Some(at) = &fl.at {
                if !at.contains(&e.face) {
                    continue;
                }
            }
            if fold_of.contains_key(&(e.a, e.b)) {
                twice.push(e.a);
            } else {
                fold_of.insert((e.a, e.b), i);
            }
        }
    }
    if !twice.is_empty() {
        return Err(BevelError {
            code: "model-invalid-argument",
            message:
                "every open edge gets at most one flange (the flanges' at faces share no open edge)"
                    .to_string(),
            detail_json: format!(
                "{{\"count\":{},\"point\":{}}}",
                twice.len(),
                fmt_vec3(mesh.position(twice[0]))
            ),
            hint: Some(
                "narrow the flanges' at selectors so each open edge (detail.point) belongs to one"
                    .to_string(),
            ),
        });
    }
    let used_folds: HashSet<usize> = fold_of.values().copied().collect();
    if let Some(idle) = (0..folds.len()).find(|i| !used_folds.contains(i)) {
        return Err(BevelError {
            code: "model-invalid-argument",
            message:
                "every flange has an open boundary edge (its at faces include a panel's edge faces)"
                    .to_string(),
            detail_json: format!("{{\"flange\":{idle},\"openEdges\":{}}}", rim_edges.len()),
            hint: Some(
                "select faces along the open edges with the flange's at (a trim or panel edge), or remove that flange".to_string(),
            ),
        });
    }

    let flanged: HashSet<(i32, i32)> = fold_of.keys().copied().collect();
    if !folds.is_empty() {
        let unfoldable = unfoldable_corners(mesh, &rim_edges, &flanged);
        if !unfoldable.is_empty() {
            return Err(BevelError {
                code: "model-precondition",
                message: "every flange end meets a plain rim at a convex or straight corner, and every flange corner turns its faces by at most 90 degrees".to_string(),
                detail_json: format!(
                    "{{\"vertices\":{},\"count\":{},\"point\":{}}}",
                    fmt_i32_list(&unfoldable[..unfoldable.len().min(32)]),
                    unfoldable.len(),
                    fmt_vec3(mesh.position(unfoldable[0]))
                ),
                hint: Some(
                    "at detail.point: flange both edges of a concave corner or end the flange one face before it (flange.at); keep the flange off a corner on a crease past 90 degrees".to_string(),
                ),
            });
        }
    }

    let rim_from: HashMap<i32, RimEdge> = rim_edges.iter().map(|&e| (e.a, e)).collect();
    let rim_to: HashMap<i32, RimEdge> = rim_edges.iter().map(|&e| (e.b, e)).collect();
    let mut plain_ends = Vec::new();
    for &RimEdge { a, b, .. } in &rim_edges {
        let Some(&fi) = fold_of.get(&(a, b)) else {
            continue;
        };
        let fl = &folds[fi];
        if fl.radius == 0.0 && fl.round == 0.0 {
            continue;
        }
        if let Some(bef) = rim_to.get(&a) {
            if !flanged.contains(&(bef.a, bef.b)) {
                plain_ends.push(a);
            }
        }
        if let Some(aft) = rim_from.get(&b) {
            if !flanged.contains(&(aft.a, aft.b)) {
                plain_ends.push(b);
            }
        }
    }
    if !plain_ends.is_empty() {
        return Err(BevelError {
            code: "model-precondition",
            message: "a rounded fold (radius or round) ends at another flange, not at a plain rim"
                .to_string(),
            detail_json: format!(
                "{{\"count\":{},\"point\":{}}}",
                plain_ends.len(),
                fmt_vec3(mesh.position(plain_ends[0]))
            ),
            hint: Some(
                "flange the neighbouring open edges too (a square flange in the flange array), or round the whole open edge".to_string(),
            ),
        });
    }

    let inset = fold_inset(mesh, &rim_edges, &flanged, thickness);
    if let Some((nw, pt, cnt)) = narrowest_fold(mesh, &p.region, &inset, tolerance) {
        return Err(BevelError {
            code: "model-precondition",
            message: "the faces along a folded edge are wider than the thickness, so the fold keeps it".to_string(),
            detail_json: format!(
                "{{\"thickness\":{},\"width\":{},\"point\":{},\"count\":{cnt}}}",
                fmt_f64(thickness),
                fmt_f64(nw),
                fmt_vec3(pt)
            ),
            hint: Some(
                "remove the support loop or narrow ring along that edge (detail.point), thin the shell, or keep the flange off it with flange.at".to_string(),
            ),
        });
    }

    let mut bands: Vec<Vec<i32>> = Vec::with_capacity(folds.len());
    for (i, fl) in folds.iter().enumerate() {
        let own_keys: HashSet<(i32, i32)> = fold_of
            .iter()
            .filter(|&(_, &j)| j == i)
            .map(|(&k, _)| k)
            .collect();
        bands.push(flange_band(mesh, p, &rim_edges, &own_keys, fl.reach, tolerance));
    }
    for (i, own) in bands.iter().enumerate() {
        let panel = connected_faces(mesh, &p.region, own);
        if panel.len() > own.len() {
            continue;
        }
        let own_rims: Vec<RimEdge> = rim_edges
            .iter()
            .copied()
            .filter(|e| fold_of.get(&(e.a, e.b)) == Some(&i))
            .collect();
        let dist = fold_distance_fn(mesh, &own_rims);
        let mut panel_reach = 0.0f64;
        for &f in &panel {
            panel_reach = panel_reach.max(dist(face_centroid(mesh, f)));
            for v in mesh.face_vertices(f) {
                panel_reach = panel_reach.max(dist(mesh.position(v)));
            }
        }
        if folds[i].reach < panel_reach {
            continue;
        }
        return Err(BevelError {
            code: "model-precondition",
            message: "a flange reaches less far than the panel extends from its edges (part of the panel stays outside the flange)".to_string(),
            detail_json: format!(
                "{{\"flange\":{i},\"reach\":{},\"panelReach\":{}}}",
                fmt_f64(folds[i].reach),
                fmt_f64(panel_reach)
            ),
            hint: Some(
                "reduce flange.reach below detail.panelReach: a flange as wide as the panel is a second skin, not a return".to_string(),
            ),
        });
    }

    let mut band_set: BTreeSet<i32> = BTreeSet::new();
    for own in &bands {
        band_set.extend(own.iter().copied());
    }
    let band: Vec<i32> = band_set.into_iter().collect();

    let mut depth_of: HashMap<i32, f64> = HashMap::new();
    for (i, fs) in bands.iter().enumerate() {
        let depth = folds[i].depth;
        for &f in fs {
            for v in mesh.face_vertices(f) {
                if let Some(&known) = depth_of.get(&v) {
                    if known != depth {
                        return Err(BevelError {
                            code: "model-invalid-argument",
                            message: "flanges whose bands meet have the same depth".to_string(),
                            detail_json: format!(
                                "{{\"depths\":[{},{}],\"point\":{}}}",
                                fmt_f64(known),
                                fmt_f64(depth),
                                fmt_vec3(mesh.position(v))
                            ),
                            hint: Some(
                                "give the flanges meeting at detail.point one depth, or shorten their reach".to_string(),
                            ),
                        });
                    }
                } else {
                    depth_of.insert(v, depth);
                }
            }
        }
    }

    for (i, fl) in folds.iter().enumerate() {
        let own = &bands[i];
        if own.is_empty() {
            continue;
        }
        let bottom = fl.depth + thickness - outer_factor * thickness;
        let mut vset = BTreeSet::new();
        for &f in own {
            for v in mesh.face_vertices(f) {
                vset.insert(v);
            }
        }
        let sub_plan = Plan {
            region: own.clone(),
            vertices: vset.into_iter().collect(),
            unit: p.unit.clone(),
            mitered: Vec::new(),
            rims: Vec::new(),
            normals: p.normals.clone(),
            band: None,
            sides: p.sides.clone(),
        };
        let lim = feasible_thickness(mesh, &sub_plan, [0.0, -1.0], bottom, tolerance, open, None);
        if lim.thickness < bottom {
            let max_depth = (lim.thickness - thickness + outer_factor * thickness).max(0.0);
            let by_str = if lim.by_collapse { "collapse" } else { "clearance" };
            let elem_key = if lim.by_collapse { "faces" } else { "vertices" };
            let pt_part = lim
                .point
                .map(|pt| format!(",\"point\":{}", fmt_vec3(pt)))
                .unwrap_or_default();
            return Err(BevelError {
                code: "model-precondition",
                message: format!("the flange fits under the panel (depth at most {max_depth})"),
                detail_json: format!(
                    "{{\"depth\":{},\"maxDepth\":{},\"limitedBy\":\"{by_str}\",\"{elem_key}\":{}{pt_part}}}",
                    fmt_f64(fl.depth),
                    fmt_f64(max_depth),
                    fmt_i32_list(&lim.elements)
                ),
                hint: Some(if max_depth > thickness {
                    "reduce flange.depth to at most detail.maxDepth, or keep the flange off tight blends with flange.at".to_string()
                } else {
                    "a tight blend or a nearby wall leaves no room: keep the flange off it with flange.at (for example the trim faces)".to_string()
                }),
            });
        }
    }

    // Remove open faces & orphan vertices
    let keep: HashSet<i32> = p.vertices.iter().copied().collect();
    let mut orphans: BTreeSet<i32> = BTreeSet::new();
    for &f in open {
        for v in mesh.face_vertices(f) {
            if !keep.contains(&v) {
                orphans.insert(v);
            }
        }
    }
    for &f in open {
        mesh.remove_face(f);
    }
    for v in orphans {
        mesh.remove_vertex(v);
    }

    // Create inner vertices & offset outer vertices
    let mut inner_of: HashMap<i32, i32> = HashMap::new();
    for &v in &p.vertices {
        let base = mesh.position(v);
        let t = thickness * eff_share(v);
        if t == 0.0 {
            inner_of.insert(v, v);
            continue;
        }
        let at = add(base, scale(p.side_unit(1, v), inner_factor * t));
        let final_in = add(at, inset.get(&v).copied().unwrap_or([0.0; 3]));
        let nv = mesh
            .add_vertex(final_in[0], final_in[1], final_in[2])
            .map_err(BevelError::from_kernel)?;
        inner_of.insert(v, nv);
        if outer_factor != 0.0 {
            let out_p = add(base, scale(p.side_unit(0, v), outer_factor * t));
            mesh.set_position(v, out_p[0], out_p[1], out_p[2]);
        }
    }

    // Build inner wall faces
    let mut inner: Vec<i32> = Vec::with_capacity(p.region.len());
    for &f in &p.region {
        let halves = mesh.face_halves(f);
        let n = halves.len();
        let lp: Vec<i32> = (0..n)
            .map(|j| mesh.h_vert[halves[(n - j) % n] as usize])
            .collect();
        let mapped: Vec<i32> = lp.iter().map(|v| inner_of[v]).collect();
        let mat = mesh.f_material[f as usize];
        let g = mesh.add_face(&mapped, mat).map_err(BevelError::from_kernel)?;
        let snapshot_src = mesh.clone_face_meta(f);
        mesh.apply_face_meta(g, &snapshot_src);
        let copies = mesh.face_halves(g);
        for ch in CornerChannelKind::ALL {
            if mesh.channels[ch as usize].is_none() {
                continue;
            }
            for j in 0..n {
                let src_h = halves[(n - j) % n];
                if let Some(val) = mesh.corner(ch, src_h).map(|s| s.to_vec()) {
                    mesh.set_corner(ch, copies[j], &val);
                }
            }
        }
        for j in 0..n {
            let a = lp[j];
            let b = lp[(j + 1) % n];
            let oh = mesh.find_half(b, a);
            if oh != NONE {
                let flags = mesh.e_flags[(oh >> 1) as usize];
                if flags != 0 {
                    let nh = mesh.find_half(inner_of[&a], inner_of[&b]);
                    if nh != NONE {
                        mesh.e_flags[(nh >> 1) as usize] = flags;
                    }
                }
            }
        }
        inner.push(g);
    }

    let inset_inner: HashSet<i32> = inset.keys().filter_map(|v| inner_of.get(v).copied()).collect();
    inner = untwist(mesh, &inner, &inset_inner, tolerance)?;

    let mut split_quads = 0usize;
    let add_wall = |mesh: &mut EditMesh,
                    quad: [i32; 4],
                    face: i32,
                    into: &mut Vec<i32>,
                    split_quads: &mut usize|
     -> Result<(), BevelError> {
        let pts = [
            mesh.position(quad[0]),
            mesh.position(quad[1]),
            mesh.position(quad[2]),
            mesh.position(quad[3]),
        ];
        let nrm = normalize(newell(&pts));
        let origin = pts[0];
        let mut dev = 0.0f64;
        for &q in &pts {
            dev = dev.max(dot(sub(q, origin), nrm).abs());
        }
        let loops: Vec<Vec<i32>> = if dev <= tolerance * 10.0 {
            vec![quad.to_vec()]
        } else if length(sub(pts[2], pts[0])) <= length(sub(pts[3], pts[1])) {
            vec![
                vec![quad[0], quad[1], quad[2]],
                vec![quad[0], quad[2], quad[3]],
            ]
        } else {
            vec![
                vec![quad[0], quad[1], quad[3]],
                vec![quad[1], quad[2], quad[3]],
            ]
        };
        if loops.len() > 1 {
            *split_quads += 1;
        }
        let meta = mesh.clone_face_meta(face);
        for lp in loops {
            let nf = mesh
                .add_face(&lp, meta.material)
                .map_err(BevelError::from_kernel)?;
            mesh.apply_face_meta(nf, &meta);
            mesh.f_label[nf as usize] = 0;
            mesh.f_role[nf as usize] = 0;
            into.push(nf);
        }
        Ok(())
    };
    let sharpen = |mesh: &mut EditMesh, x: i32, y: i32| {
        let h = mesh.find_half(x, y);
        if h != NONE {
            let e = (h >> 1) as usize;
            mesh.e_flags[e] = merge_flags(mesh.e_flags[e], EDGE_SHARP);
        }
    };

    // Build flange faces
    let mut flange_faces: Vec<i32> = Vec::new();
    let mut top_of: HashMap<i32, i32> = HashMap::new();
    let mut bottom_of: HashMap<i32, i32> = HashMap::new();
    if !folds.is_empty() {
        let mut bverts: BTreeSet<i32> = BTreeSet::new();
        for &f in &band {
            for v in mesh.face_vertices(f) {
                bverts.insert(v);
            }
        }
        for v in bverts {
            let d = p.side_unit(1, v);
            let skin = mesh.position(v);
            let depth = depth_of[&v];
            let top = add(sub(skin, scale(d, depth)), inset.get(&v).copied().unwrap_or([0.0; 3]));
            let bot = sub(skin, scale(d, depth + thickness));
            top_of.insert(
                v,
                mesh.add_vertex(top[0], top[1], top[2])
                    .map_err(BevelError::from_kernel)?,
            );
            bottom_of.insert(
                v,
                mesh.add_vertex(bot[0], bot[1], bot[2])
                    .map_err(BevelError::from_kernel)?,
            );
        }
        let in_band: HashSet<i32> = band.iter().copied().collect();
        for &f in &band {
            let halves = mesh.face_halves(f);
            let n = halves.len();
            let lp: Vec<i32> = halves.iter().map(|&h| mesh.h_vert[h as usize]).collect();
            let meta = mesh.clone_face_meta(f);
            for reversed in [false, true] {
                let copies_map = if reversed { &bottom_of } else { &top_of };
                let order: Vec<usize> = (0..n)
                    .map(|j| if reversed { (n - j) % n } else { j })
                    .collect();
                let verts: Vec<i32> = order.iter().map(|&j| copies_map[&lp[j]]).collect();
                let g = mesh
                    .add_face(&verts, meta.material)
                    .map_err(BevelError::from_kernel)?;
                mesh.apply_face_meta(g, &meta);
                let made = mesh.face_halves(g);
                for ch in CornerChannelKind::ALL {
                    if mesh.channels[ch as usize].is_none() {
                        continue;
                    }
                    for j in 0..n {
                        if let Some(val) = mesh.corner(ch, halves[order[j]]).map(|s| s.to_vec()) {
                            mesh.set_corner(ch, made[j], &val);
                        }
                    }
                }
                flange_faces.push(g);
            }
            for &h in &halves {
                let twin = mesh.h_face[(h ^ 1) as usize];
                let a = mesh.h_vert[h as usize];
                let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
                if (twin != NONE && in_band.contains(&twin)) || flanged.contains(&(a, b)) {
                    continue;
                }
                let at = top_of[&a];
                let bt = top_of[&b];
                let ab = bottom_of[&a];
                let bb = bottom_of[&b];
                add_wall(mesh, [bt, at, ab, bb], f, &mut flange_faces, &mut split_quads)?;
                sharpen(mesh, bt, at);
                sharpen(mesh, ab, bb);
            }
        }
    }

    // Build rim faces & fold walls/caps
    let mut rims: Vec<i32> = Vec::new();
    let mut caps: Vec<(i32, i32)> = Vec::new();
    for &RimEdge { a, b, face } in &rim_edges {
        let a2 = inner_of[&a];
        let b2 = inner_of[&b];
        if taper_map.is_some() {
            sharpen(mesh, b, a);
            continue;
        }
        if !flanged.contains(&(a, b)) {
            add_wall(mesh, [b, a, a2, b2], face, &mut rims, &mut split_quads)?;
            sharpen(mesh, b, a);
            sharpen(mesh, a2, b2);
            continue;
        }
        let at = top_of[&a];
        let bt = top_of[&b];
        let ab = bottom_of[&a];
        let bb = bottom_of[&b];
        let starts_here = rim_to
            .get(&a)
            .map_or(false, |bef| !flanged.contains(&(bef.a, bef.b)));
        let ends_here = rim_from
            .get(&b)
            .map_or(false, |aft| !flanged.contains(&(aft.a, aft.b)));
        add_wall(mesh, [b, a, ab, bb], face, &mut flange_faces, &mut split_quads)?;
        if starts_here {
            add_wall(mesh, [a, a2, at, ab], face, &mut flange_faces, &mut split_quads)?;
            caps.push((a, a2));
        }
        if ends_here {
            add_wall(mesh, [bb, bt, b2, b], face, &mut flange_faces, &mut split_quads)?;
            caps.push((b, b2));
        }
        add_wall(mesh, [a2, b2, bt, at], face, &mut flange_faces, &mut split_quads)?;
        sharpen(mesh, b, a);
        sharpen(mesh, a2, b2);
        sharpen(mesh, ab, bb);
        sharpen(mesh, bt, at);
    }

    let mut overlapping: Vec<i32> = Vec::new();
    for &(skin, inn) in &caps {
        let h = mesh.find_half(skin, inn);
        if h == NONE {
            continue;
        }
        let f0 = mesh.h_face[h as usize];
        let f1 = mesh.h_face[(h ^ 1) as usize];
        if f0 == NONE || f1 == NONE {
            continue;
        }
        if dot(face_normal(mesh, f0), face_normal(mesh, f1)) < -0.5 {
            overlapping.push(skin);
        }
    }
    if !overlapping.is_empty() {
        return Err(BevelError {
            code: "model-precondition",
            message: "every flange end turns away from the plain rim it meets".to_string(),
            detail_json: format!(
                "{{\"vertices\":{},\"count\":{},\"point\":{}}}",
                fmt_i32_list(&overlapping[..overlapping.len().min(32)]),
                overlapping.len(),
                fmt_vec3(mesh.position(overlapping[0]))
            ),
            hint: Some(
                "end the flange where the open edge runs straight or turns away (flange.at), or flange the neighbouring edge too".to_string(),
            ),
        });
    }

    if split_quads > 0 {
        diagnostics.push(ShellDiagnostic {
            severity: "info",
            message: format!(
                "{split_quads} non-planar rim quad(s) were split into triangles along their shorter diagonal"
            ),
            detail_json: format!("{{\"quads\":{split_quads}}}"),
        });
    }

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    if !inner.is_empty() {
        mark_role(mesh, &inner, label, "inner");
        counts.insert("inner".to_string(), inner.len());
    }
    if !rims.is_empty() {
        mark_role(mesh, &rims, label, "rim");
        counts.insert("rim".to_string(), rims.len());
    }
    if !flange_faces.is_empty() {
        let inset_top: HashSet<i32> = inset.keys().filter_map(|v| top_of.get(v).copied()).collect();
        flange_faces = untwist(mesh, &flange_faces, &inset_top, tolerance)?;
        mark_role(mesh, &flange_faces, label, "flange");
        counts.insert("flange".to_string(), flange_faces.len());
    }

    // Soft thickness assertion + nearWalls diagnostic
    let banded_set: HashSet<i32> = p.band.iter().flatten().copied().collect();
    let full_indices: Vec<usize> = p
        .region
        .iter()
        .enumerate()
        .filter(|&(_, &f)| {
            !banded_set.contains(&f)
                && mesh
                    .face_vertices(f)
                    .into_iter()
                    .all(|v| eff_share(v) == 1.0)
        })
        .map(|(i, _)| i)
        .collect();
    let allowed = tolerance + thickness * CURVED_TOLERANCE;
    let mut off_faces: Vec<i32> = Vec::new();
    let mut min_m = f64::INFINITY;
    let mut max_m = f64::NEG_INFINITY;
    for &i in &full_indices {
        let f = p.region[i];
        let g = inner[i];
        let measured = dot(
            sub(face_centroid(mesh, f), face_centroid(mesh, g)),
            face_normal(mesh, f),
        );
        min_m = min_m.min(measured);
        max_m = max_m.max(measured);
        if (measured - thickness).abs() > allowed {
            off_faces.push(f);
        }
    }
    struct NearWall {
        vertex: i32,
        thickness: f64,
        distance: f64,
        partner: i32,
    }
    let near_info = relief.map(|rel| {
        let relieved = !rel.share.is_empty();
        let keys: Vec<i32> = if relieved {
            rel.share.keys().copied().collect()
        } else {
            rel.distance.keys().copied().collect()
        };
        let mut walls: Vec<NearWall> = keys
            .into_iter()
            .map(|v| NearWall {
                vertex: inner_of[&v],
                thickness: thickness * eff_share(v),
                distance: rel.distance[&v],
                partner: rel.partner[&v],
            })
            .collect();
        walls.sort_by(|a, b| {
            a.thickness
                .total_cmp(&b.thickness)
                .then_with(|| a.distance.total_cmp(&b.distance))
                .then_with(|| a.vertex.cmp(&b.vertex))
        });
        (rel.clearance, relieved, walls)
    });
    if !off_faces.is_empty() || near_info.is_some() {
        let sampled_msg = format!(
            "{} of {} sampled wall(s) differ from thickness {thickness} by more than {allowed}",
            off_faces.len(),
            full_indices.len()
        );
        let (msg, pt, near_json) = match &near_info {
            Some((clr, relieved, walls)) if !walls.is_empty() => {
                let first = &walls[0];
                let min_d = walls.iter().map(|w| w.distance).fold(f64::INFINITY, f64::min);
                let m = if *relieved {
                    format!(
                        "{} wall vertex(es) relieved to as little as {} to keep {clr} from another part; {sampled_msg}",
                        walls.len(),
                        first.thickness
                    )
                } else {
                    format!(
                        "{} wall vertex(es) come within {min_d} of another part's wall (clearance {clr}; clamp with direction 'in' relieves them); {sampled_msg}",
                        walls.len()
                    )
                };
                let nw_list: Vec<String> = walls
                    .iter()
                    .take(LOCATION_LIMIT)
                    .map(|w| {
                        format!(
                            "{{\"vertex\":{},\"thickness\":{},\"distance\":{},\"partner\":{}}}",
                            w.vertex,
                            fmt_f64(w.thickness),
                            fmt_f64(w.distance),
                            w.partner
                        )
                    })
                    .collect();
                let nj = format!(
                    ",\"nearWalls\":[{}],\"nearCount\":{},\"relieved\":{},\"clearance\":{}",
                    nw_list.join(","),
                    walls.len(),
                    relieved,
                    fmt_f64(*clr)
                );
                (m, mesh.position(first.vertex), nj)
            }
            _ => {
                let pt = face_centroid(mesh, off_faces[0]);
                (sampled_msg, pt, String::new())
            }
        };
        diagnostics.push(ShellDiagnostic {
            severity: "warn",
            message: msg,
            detail_json: format!(
                "{{\"thickness\":{},\"sampled\":{},\"off\":{},\"minMeasured\":{},\"maxMeasured\":{},\"faces\":{},\"point\":{}{near_json}}}",
                fmt_f64(thickness),
                full_indices.len(),
                off_faces.len(),
                fmt_f64(min_m),
                fmt_f64(max_m),
                fmt_i32_list(&off_faces[..off_faces.len().min(LOCATION_LIMIT)]),
                fmt_vec3(pt)
            ),
        });
    }

    // Crossing check
    let mut written: HashSet<i32> = HashSet::new();
    written.extend(&p.region);
    written.extend(&inner);
    written.extend(&rims);
    written.extend(&flange_faces);
    let (all_contacts, _) = face_contacts(mesh, usize::MAX, tolerance, Some(&written));
    let crossings: Vec<[i32; 2]> = all_contacts
        .into_iter()
        .filter(|c| c.contact == Contact::Cross)
        .map(|c| c.faces)
        .collect();
    if !crossings.is_empty() {
        let parts = edge_components(before);
        let mut skin_of: HashMap<i32, i32> = HashMap::new();
        for map in [&inner_of, &top_of, &bottom_of] {
            for (&v, &copy) in map {
                skin_of.insert(copy, v);
            }
        }
        let mut part_of_skin: HashMap<i32, usize> = HashMap::new();
        for &f in &p.region {
            if let Some(&pid) = parts.of.get(&f) {
                for v in before.face_vertices(f) {
                    part_of_skin.insert(v, pid);
                }
            }
        }
        let part_of_face = |f: i32| -> isize {
            if written.contains(&f) {
                let v0 = mesh.face_vertices(f)[0];
                if let Some(&orig_v) = skin_of.get(&v0) {
                    if let Some(&pid) = part_of_skin.get(&orig_v) {
                        return pid as isize;
                    }
                }
                if let Some(&pid) = part_of_skin.get(&v0) {
                    return pid as isize;
                }
                -1
            } else {
                parts.of.get(&f).map_or(-1, |&id| id as isize)
            }
        };
        let region_set: HashSet<i32> = p.region.iter().copied().collect();
        let (before_contacts, _) = face_contacts(before, usize::MAX, tolerance, Some(&region_set));
        let mut crossed_parts: HashSet<(isize, isize)> = HashSet::new();
        for c in before_contacts {
            if c.contact != Contact::Cross {
                continue;
            }
            let pa = parts.of.get(&c.faces[0]).map_or(-1, |&x| x as isize);
            let pb = parts.of.get(&c.faces[1]).map_or(-1, |&x| x as isize);
            crossed_parts.insert(if pa < pb { (pa, pb) } else { (pb, pa) });
        }
        let fresh: Vec<[i32; 2]> = crossings
            .iter()
            .copied()
            .filter(|&[x, y]| {
                let px = part_of_face(x);
                let py = part_of_face(y);
                let key = if px < py { (px, py) } else { (py, px) };
                !crossed_parts.contains(&key)
            })
            .collect();
        if !fresh.is_empty() {
            let at: Vec<Vec3> = fresh
                .iter()
                .take(LOCATION_LIMIT)
                .map(|&[a, b]| scale(add(face_centroid(mesh, a), face_centroid(mesh, b)), 0.5))
                .collect();
            return Err(BevelError {
                code: "model-degenerate",
                message: "no shell wall crosses another face".to_string(),
                detail_json: format!("{{\"pairs\":{},\"at\":{}}}", fresh.len(), fmt_vec3_list(&at)),
                hint: Some(
                    "the walls run into nearby geometry near detail.at; reduce thickness, shell inward, or move the parts apart".to_string(),
                ),
            });
        }
        let pairs: Vec<[i32; 2]> = crossings.iter().copied().take(CROSSING_PAIRS).collect();
        let pts: Vec<Vec3> = pairs
            .iter()
            .take(LOCATION_LIMIT)
            .map(|&[a, b]| scale(add(face_centroid(mesh, a), face_centroid(mesh, b)), 0.5))
            .collect();
        let pairs_json: Vec<String> = pairs.iter().map(|&[a, b]| format!("[{a},{b}]")).collect();
        diagnostics.push(ShellDiagnostic {
            severity: "warn",
            message: format!(
                "the shell self-intersects: {} face pair(s) cross (partial result); inspect detail.points",
                crossings.len()
            ),
            detail_json: format!(
                "{{\"certainty\":\"confirmed\",\"total\":{},\"pairs\":[{}],\"points\":{}}}",
                crossings.len(),
                pairs_json.join(","),
                fmt_vec3_list(&pts)
            ),
        });
    }

    // Round folds via bevel_full
    let mut bends: Vec<([i32; 2], f64, bool)> = Vec::new();
    for &RimEdge { a, b, .. } in &rim_edges {
        let Some(&fi) = fold_of.get(&(a, b)) else {
            continue;
        };
        let fl = &folds[fi];
        if fl.radius > 0.0 {
            bends.push(([a, b], fl.radius + thickness, true));
            bends.push(([bottom_of[&a], bottom_of[&b]], fl.radius + thickness, false));
            bends.push(([inner_of[&a], inner_of[&b]], fl.radius, false));
            bends.push(([top_of[&a], top_of[&b]], fl.radius, false));
        } else if fl.round > 0.0 {
            bends.push(([a, b], fl.round, true));
            if fl.round - thickness > tolerance {
                bends.push(([inner_of[&a], inner_of[&b]], fl.round - thickness, false));
            }
        }
    }

    let mut bevel_report: Option<BevelFullReport> = None;
    if !bends.is_empty() {
        let flange_idx = if label == 0 {
            -1
        } else {
            mesh.name_index_role("flange")
        };
        let count_flange_faces = |m: &EditMesh| -> usize {
            m.faces()
                .into_iter()
                .filter(|&f| m.f_label[f as usize] == label && m.f_role[f as usize] == flange_idx)
                .count()
        };
        let prev_flange = if label == 0 {
            0
        } else {
            count_flange_faces(mesh).saturating_sub(counts.get("flange").copied().unwrap_or(0))
        };
        let mut per_edge: BTreeMap<i32, PerEdgeBevel> = BTreeMap::new();
        let mut widest = 0.0f64;
        for ([u, v], w, skin) in bends {
            widest = widest.max(w);
            let h = mesh.find_half(u, v);
            let h = if h == NONE { mesh.find_half(v, u) } else { h };
            if h != NONE {
                per_edge.insert(
                    h >> 1,
                    PerEdgeBevel {
                        width: w,
                        role: if skin { None } else { Some("flange".to_string()) },
                    },
                );
            }
        }
        let edge_ids: Vec<i32> = per_edge.keys().copied().collect();
        let b_opts = BevelFullOptions {
            width: widest,
            segments: ROUND_SEGMENTS,
            material: None,
            tolerance,
            per_edge,
        };
        let attr = crate::ops::primitives::Attribution {
            label,
            material: 0,
            tag: -1,
        };
        let rep = bevel_full(mesh, &edge_ids, &b_opts, attr)?;
        if rep.clamped_count > 0 {
            let ce: Vec<String> = rep
                .clamped_edges
                .iter()
                .map(|c| {
                    format!(
                        "{{\"from\":{},\"to\":{},\"width\":{}}}",
                        fmt_vec3(c.from),
                        fmt_vec3(c.to),
                        fmt_f64(c.width)
                    )
                })
                .collect();
            return Err(BevelError {
                code: "model-precondition",
                message: "the rounded fold or skin round keeps its radius (no clamp)".to_string(),
                detail_json: format!(
                    "{{\"requested\":{},\"clamped\":{},\"minWidth\":{},\"edges\":[{}]}}",
                    fmt_f64(rep.requested),
                    rep.clamped_count,
                    fmt_f64(rep.min_width),
                    ce.join(",")
                ),
                hint: Some(
                    "reduce flange.radius or flange.round to below detail.minWidth: the faces along the edge, the flange or the fold wall leave no more room".to_string(),
                ),
            });
        }
        for (role, &cnt) in &rep.counts {
            if role != "flange" {
                *counts.entry(role.clone()).or_insert(0) += cnt;
            }
        }
        let new_flange = if label == 0 {
            counts.get("flange").copied().unwrap_or(0)
                + rep.counts.get("flange").copied().unwrap_or(0)
        } else {
            count_flange_faces(mesh).saturating_sub(prev_flange)
        };
        counts.insert("flange".to_string(), new_flange);
        bevel_report = Some(rep);
    }

    Ok(ShellFullReport {
        counts,
        inner,
        rims,
        diagnostics: std::mem::take(diagnostics),
        bevel_report,
        requested_thickness: thickness,
        applied_thickness: thickness,
        clamped: false,
        limited_by: None,
        max_thickness: None,
    })
}

struct FaceMeta {
    material: i32,
    label: i32,
    role: i32,
    flags: u8,
    tags: Vec<u32>,
}

trait FaceMetaExt {
    fn clone_face_meta(&self, f: i32) -> FaceMeta;
    fn apply_face_meta(&mut self, f: i32, meta: &FaceMeta);
}

impl FaceMetaExt for EditMesh {
    fn clone_face_meta(&self, f: i32) -> FaceMeta {
        let fu = f as usize;
        let w = self.tag_words;
        FaceMeta {
            material: self.f_material[fu],
            label: self.f_label[fu],
            role: self.f_role[fu],
            flags: self.f_flags[fu],
            tags: self.f_tags[fu * w..(fu + 1) * w].to_vec(),
        }
    }

    fn apply_face_meta(&mut self, f: i32, meta: &FaceMeta) {
        let fu = f as usize;
        self.f_material[fu] = meta.material;
        self.f_label[fu] = meta.label;
        self.f_role[fu] = meta.role;
        self.f_flags[fu] = meta.flags;
        let w = self.tag_words.min(meta.tags.len());
        for wi in 0..w {
            self.f_tags[fu * self.tag_words + wi] = meta.tags[wi];
        }
    }
}
