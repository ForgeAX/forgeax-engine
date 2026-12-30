//! Full-contract UV islands, measurement, LSCM, ExpMap, Rectify, and SLIM-refined `uv.unwrap`
//! matching `packages/modeling/src/compute/uv-ts.ts` (lines 1-1545) bit-for-bit.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::dmath::{atan2, cos, sin};
use crate::mesh::geom::{cross, dot, length, normalize, sub, Vec3};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, NONE};
use crate::ops::bevel_full::BevelError;
use crate::uv::fxem::{decode_fxem, encode_corner_uvs};
use crate::uv::slim_full::{
    accept_refinement, overlap_pairs, slim, slim_energy, LayoutFacts, RefineVerdict, SlimIsland,
};
use crate::uv::sparse_full::{
    least_squares_cholesky, solve_sparse_full, SolveMethod, SolveParams, TripletBuilder, WorkBudget,
};

pub type Uv = [f64; 2];

const EXACT_PAIR_LIMIT: usize = 1024;
const FALLBACK_DISTORTION: f64 = 4.0;
pub const DISTORTION_CLIP: f64 = 100.0;
const STRAIGHT_SHARE: f64 = 0.4;
const STRAIGHT_GROWTH: f64 = 1.1;
pub const UP_STRENGTH: f64 = 0.2;

pub struct UnionFind {
    parent: Vec<usize>,
    rank: Vec<u8>,
}

impl UnionFind {
    pub fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
            rank: vec![0; n],
        }
    }

    pub fn find(&mut self, mut x: usize) -> usize {
        let mut root = x;
        while self.parent[root] != root {
            root = self.parent[root];
        }
        while self.parent[x] != root {
            let next = self.parent[x];
            self.parent[x] = root;
            x = next;
        }
        root
    }

    pub fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra == rb {
            return;
        }
        if self.rank[ra] < self.rank[rb] {
            self.parent[ra] = rb;
        } else if self.rank[ra] > self.rank[rb] {
            self.parent[rb] = ra;
        } else {
            self.parent[rb] = ra;
            self.rank[ra] += 1;
        }
    }
}

#[derive(Debug, Clone)]
pub struct Island {
    pub faces: Vec<i32>,
    pub vertex_of: Vec<i32>,
    pub element: HashMap<i32, usize>,
    pub triangles: Vec<usize>,
    pub boundary: Vec<i32>,
}

pub struct IslandsResult {
    pub islands: Vec<Island>,
    pub face_island: Vec<i32>,
}

#[inline]
pub fn island_point(mesh: &EditMesh, island: &Island, k: usize) -> Vec3 {
    mesh.position(island.vertex_of[k])
}

pub fn islands_of(
    mesh: &EditMesh,
    mut joined: impl FnMut(i32) -> bool,
    work: &mut WorkBudget,
    faces_opt: Option<&[i32]>,
) -> Result<IslandsResult, BevelError> {
    let owned_faces;
    let faces: &[i32] = match faces_opt {
        Some(f) => f,
        None => {
            owned_faces = mesh.faces();
            &owned_faces
        }
    };
    let mut face_local: HashMap<i32, usize> = HashMap::with_capacity(faces.len());
    let mut half_local: HashMap<i32, usize> = HashMap::with_capacity(faces.len() * 4);
    for &f in faces {
        let fl = face_local.len();
        face_local.insert(f, fl);
        for h in mesh.face_halves(f) {
            let hl = half_local.len();
            half_local.insert(h, hl);
        }
    }
    work.spend(half_local.len() as f64)?;
    let mut face_sets = UnionFind::new(face_local.len());
    let mut corners = UnionFind::new(half_local.len());
    for &f in faces {
        let fi = face_local[&f];
        for h in mesh.face_halves(f) {
            let t = h ^ 1;
            let tf = mesh.h_face[t as usize];
            let Some(&gi) = face_local.get(&tf) else {
                continue;
            };
            if !joined(h) {
                continue;
            }
            face_sets.union(fi, gi);
            let h_next = mesh.h_next[h as usize];
            let t_next = mesh.h_next[t as usize];
            corners.union(half_local[&h], half_local[&t_next]);
            corners.union(half_local[&h_next], half_local[&t]);
        }
    }

    let mut index: HashMap<usize, usize> = HashMap::new();
    let mut face_island = vec![NONE; mesh.face_high_water as usize];
    let mut islands: Vec<Island> = Vec::new();
    let mut locals: Vec<HashMap<usize, usize>> = Vec::new();
    for &f in faces {
        let root = face_sets.find(face_local[&f]);
        let i = if let Some(&idx) = index.get(&root) {
            idx
        } else {
            let idx = islands.len();
            index.insert(root, idx);
            islands.push(Island {
                faces: Vec::new(),
                vertex_of: Vec::new(),
                element: HashMap::new(),
                triangles: Vec::new(),
                boundary: Vec::new(),
            });
            locals.push(HashMap::new());
            idx
        };
        face_island[f as usize] = i as i32;
        let island = &mut islands[i];
        let local = &mut locals[i];
        island.faces.push(f);
        let halves = mesh.face_halves(f);
        for &h in &halves {
            let croot = corners.find(half_local[&h]);
            let k = if let Some(&existing) = local.get(&croot) {
                existing
            } else {
                let next_k = island.vertex_of.len();
                local.insert(croot, next_k);
                island.vertex_of.push(mesh.h_vert[h as usize]);
                next_k
            };
            island.element.insert(h, k);
        }
        let pts: Vec<Vec3> = halves
            .iter()
            .map(|&h| mesh.position(mesh.h_vert[h as usize]))
            .collect();
        let Some(indices) = triangulate_loop(&pts) else {
            return Err(BevelError {
                code: "model-degenerate",
                message: "every face triangulates in its best-fit plane".to_string(),
                detail_json: format!("{{\"face\":{f}}}"),
                hint: Some(
                    "the face overlaps itself; split or repair it before unwrapping".to_string(),
                ),
            });
        };
        for k in indices {
            island.triangles.push(island.element[&halves[k]]);
        }
    }
    for island in &mut islands {
        for &f in &island.faces {
            for h in mesh.face_halves(f) {
                let g = mesh.h_face[(h ^ 1) as usize];
                if g == NONE
                    || !joined(h)
                    || face_island[g as usize] != face_island[f as usize]
                {
                    island.boundary.push(h);
                }
            }
        }
    }
    Ok(IslandsResult {
        islands,
        face_island,
    })
}

pub fn boundary_loops(mesh: &EditMesh, island: &Island) -> Vec<Vec<usize>> {
    let mut out: HashMap<usize, i32> = HashMap::new();
    for &h in &island.boundary {
        let k = island.element[&h];
        out.entry(k).or_insert(h);
    }
    let mut visited: BTreeSet<i32> = BTreeSet::new();
    let mut loops = Vec::new();
    for &start in &island.boundary {
        if visited.contains(&start) {
            continue;
        }
        let mut lp = Vec::new();
        let mut cur = Some(start);
        while let Some(h) = cur {
            if !visited.insert(h) {
                break;
            }
            lp.push(island.element[&h]);
            let next_el = island.element[&mesh.h_next[h as usize]];
            cur = out.get(&next_el).copied();
        }
        loops.push(lp);
    }
    loops
}

fn loop_length(mesh: &EditMesh, island: &Island, lp: &[usize]) -> f64 {
    let mut total = 0.0;
    for i in 0..lp.len() {
        let a = island_point(mesh, island, lp[i]);
        let b = island_point(mesh, island, lp[(i + 1) % lp.len()]);
        total += length(sub(b, a));
    }
    total
}

fn farthest_pair(mesh: &EditMesh, island: &Island, candidates: &[usize]) -> (usize, usize) {
    let d2 = |a: usize, b: usize| {
        let d = sub(island_point(mesh, island, a), island_point(mesh, island, b));
        dot(d, d)
    };
    let mut best = (candidates[0], candidates[0]);
    let mut best_dist = -1.0f64;
    if candidates.len() <= EXACT_PAIR_LIMIT {
        for i in 0..candidates.len() {
            for j in (i + 1)..candidates.len() {
                let d = d2(candidates[i], candidates[j]);
                if d > best_dist {
                    best_dist = d;
                    best = (candidates[i], candidates[j]);
                }
            }
        }
        return best;
    }
    let farthest_from = |a: usize| {
        let mut far = a;
        let mut dist = -1.0f64;
        for &k in candidates {
            let d = d2(a, k);
            if d > dist {
                dist = d;
                far = k;
            }
        }
        far
    };
    let a = farthest_from(candidates[0]);
    (a, farthest_from(a))
}

#[derive(Debug, Clone)]
pub struct SolvedUv {
    pub uv: Vec<f64>,
    pub iterations: usize,
    pub residual: f64,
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

fn island_failure(
    code: &'static str,
    expected: &str,
    mesh: &EditMesh,
    island: &Island,
    index: usize,
    hint: &str,
) -> BevelError {
    let pos = mesh.position(island.vertex_of[0]);
    BevelError {
        code,
        message: expected.to_string(),
        detail_json: format!(
            "{{\"island\":{index},\"faces\":{},\"position\":{}}}",
            island.faces.len(),
            fmt_vec3(pos)
        ),
        hint: Some(hint.to_string()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnwrapMethod {
    Lscm,
    Expmap,
    Rectify,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinMode {
    Boundary,
    Extent,
}

#[derive(Debug, Clone)]
pub struct UnwrapJobParams {
    pub method: UnwrapMethod,
    pub pins: PinMode,
    pub tolerance: f64,
    pub max_iterations: Option<usize>,
    pub start_expmap: bool,
    pub refine_slim: bool,
}

fn lscm(
    mesh: &EditMesh,
    island: &Island,
    index: usize,
    params: &UnwrapJobParams,
    work: &mut WorkBudget,
    start: Option<&[f64]>,
) -> Result<SolvedUv, BevelError> {
    let loops: Vec<(Vec<usize>, f64)> = boundary_loops(mesh, island)
        .into_iter()
        .map(|lp| {
            let len = loop_length(mesh, island, &lp);
            (lp, len)
        })
        .collect();
    if loops.is_empty() {
        return Err(island_failure(
            "model-precondition",
            "every LSCM island has a boundary loop",
            mesh,
            island,
            index,
            "the island is a closed surface: mark a seam (m.markSeam) that opens it, or use method expmap for a small patch",
        ));
    }
    let mut longest_idx = 0usize;
    for i in 1..loops.len() {
        if loops[i].1 > loops[longest_idx].1 {
            longest_idx = i;
        }
    }
    let n = island.vertex_of.len();
    let all: Vec<usize> = (0..n).collect();
    let (a, b) = match params.pins {
        PinMode::Boundary => farthest_pair(mesh, island, &loops[longest_idx].0),
        PinMode::Extent => farthest_pair(mesh, island, &all),
    };
    let span = length(sub(
        island_point(mesh, island, b),
        island_point(mesh, island, a),
    ));
    let tris = &island.triangles;
    let mut reach = 0.0f64;
    let p_zero = island_point(mesh, island, 0);
    for k in 1..n {
        reach = reach.max(length(sub(island_point(mesh, island, k), p_zero)));
    }
    if !(span > 0.0) || !(reach > 0.0) {
        return Err(island_failure(
            "model-degenerate",
            "the island spans a positive distance",
            mesh,
            island,
            index,
            "the island collapses to a point; delete or repair it",
        ));
    }
    let mut pinned: HashMap<usize, Uv> = HashMap::new();
    pinned.insert(a, [0.0, 0.0]);
    pinned.insert(b, [span, 0.0]);
    let mut column = vec![NONE; n];
    let mut free = 0usize;
    for k in 0..n {
        if !pinned.contains_key(&k) {
            column[k] = free as i32;
            free += 1;
        }
    }
    let flat_limit = 1e-12 * reach * reach;
    let mut good: Vec<usize> = Vec::new();
    let mut covered = vec![0u8; n];
    for t in (0..tris.len()).step_by(3) {
        let p0 = island_point(mesh, island, tris[t]);
        let p1 = island_point(mesh, island, tris[t + 1]);
        let p2 = island_point(mesh, island, tris[t + 2]);
        if length(cross(sub(p1, p0), sub(p2, p0))) <= flat_limit {
            continue;
        }
        good.push(t);
        covered[tris[t]] = 1;
        covered[tris[t + 1]] = 1;
        covered[tris[t + 2]] = 1;
    }
    for k in 0..n {
        if covered[k] == 0 {
            return Err(BevelError {
                code: "model-degenerate",
                message: "every island vertex lies on a triangle with positive area".to_string(),
                detail_json: format!(
                    "{{\"island\":{index},\"position\":{}}}",
                    fmt_vec3(island_point(mesh, island, k))
                ),
                hint: Some(
                    "remove the zero-area faces around this vertex (m.cleanup) before unwrapping"
                        .to_string(),
                ),
            });
        }
    }
    work.spend((good.len() * 12) as f64)?;
    let mut system = TripletBuilder::new(good.len() * 2, free * 2);
    let mut rhs = vec![0.0; good.len() * 2];
    for (row, &t) in good.iter().enumerate() {
        let ids = [tris[t], tris[t + 1], tris[t + 2]];
        let p0 = island_point(mesh, island, ids[0]);
        let p1 = island_point(mesh, island, ids[1]);
        let p2 = island_point(mesh, island, ids[2]);
        let e1 = sub(p1, p0);
        let x = normalize(e1);
        let normal = cross(e1, sub(p2, p0));
        let y = normalize(cross(normal, x));
        let p20 = sub(p2, p0);
        let z: [Uv; 3] = [[0.0, 0.0], [length(e1), 0.0], [dot(p20, x), dot(p20, y)]];
        let w = 1.0 / length(normal).sqrt();
        for j in 0..3 {
            let za = z[(j + 2) % 3];
            let zb = z[(j + 1) % 3];
            let re = (za[0] - zb[0]) * w;
            let im = (za[1] - zb[1]) * w;
            let k = ids[j];
            if let Some(&pin) = pinned.get(&k) {
                rhs[2 * row] -= re * pin[0] - im * pin[1];
                rhs[2 * row + 1] -= im * pin[0] + re * pin[1];
                continue;
            }
            let c = column[k] as usize;
            system.add(2 * row, 2 * c, re);
            system.add(2 * row, 2 * c + 1, -im);
            system.add(2 * row + 1, 2 * c, im);
            system.add(2 * row + 1, 2 * c + 1, re);
        }
    }
    let mut initial_vec: Option<Vec<f64>> = None;
    if let Some(st) = start {
        let ax = st[2 * a];
        let ay = st[2 * a + 1];
        let bx = st[2 * b];
        let by = st[2 * b + 1];
        let dx = bx - ax;
        let dy = by - ay;
        let d2 = dx * dx + dy * dy;
        if d2 > 0.0 {
            let re = (span * dx) / d2;
            let im = (-span * dy) / d2;
            let mut init = vec![0.0; free * 2];
            for k in 0..n {
                let c = column[k];
                if c == NONE {
                    continue;
                }
                let cu = c as usize;
                let x = st[2 * k] - ax;
                let y = st[2 * k + 1] - ay;
                init[2 * cu] = x * re - y * im;
                init[2 * cu + 1] = x * im + y * re;
            }
            initial_vec = Some(init);
        }
    }
    let matrix = system.to_csr();
    let solved = match least_squares_cholesky(&matrix, &rhs, work)? {
        Some(direct) => direct,
        None => {
            let sp = SolveParams {
                method: SolveMethod::Cgls,
                tolerance: Some(params.tolerance),
                max_iterations: params.max_iterations,
                jacobi_precondition: true,
            };
            match solve_sparse_full(&matrix, &rhs, &sp, work, initial_vec.as_deref()) {
                Ok(out) => out,
                Err(cause) => {
                    let detail = if cause.detail_json.ends_with('}') {
                        let inner = &cause.detail_json[..cause.detail_json.len() - 1];
                        if inner.len() > 1 {
                            format!("{inner},\"island\":{index}}}")
                        } else {
                            format!("{{\"island\":{index}}}")
                        }
                    } else {
                        format!("{{\"island\":{index}}}")
                    };
                    return Err(BevelError {
                        code: cause.code,
                        message: cause.message,
                        detail_json: detail,
                        hint: cause.hint,
                    });
                }
            }
        }
    };
    let mut uv = vec![0.0; 2 * n];
    for k in 0..n {
        if let Some(&pin) = pinned.get(&k) {
            uv[2 * k] = pin[0];
            uv[2 * k + 1] = pin[1];
        } else {
            let c = column[k] as usize;
            uv[2 * k] = solved.x[2 * c];
            uv[2 * k + 1] = solved.x[2 * c + 1];
        }
    }
    Ok(SolvedUv {
        uv,
        iterations: solved.iterations,
        residual: solved.residual,
    })
}

#[inline]
pub fn signed_area(a: Uv, b: Uv, c: Uv) -> f64 {
    ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) * 0.5
}

fn oriented(island: &Island, values: &[f64]) -> (Vec<Uv>, f64) {
    let n = island.vertex_of.len();
    let mut uv: Vec<Uv> = (0..n).map(|k| [values[2 * k], values[2 * k + 1]]).collect();
    let mut signed = 0.0;
    for t in (0..island.triangles.len()).step_by(3) {
        signed += signed_area(
            uv[island.triangles[t]],
            uv[island.triangles[t + 1]],
            uv[island.triangles[t + 2]],
        );
    }
    if signed < 0.0 {
        for p in &mut uv {
            p[1] = -p[1];
        }
    }
    (uv, signed)
}

fn element_normals(mesh: &EditMesh, island: &Island) -> Vec<Vec3> {
    let mut normals = vec![[0.0; 3]; island.vertex_of.len()];
    let tris = &island.triangles;
    for t in (0..tris.len()).step_by(3) {
        let ids = [tris[t], tris[t + 1], tris[t + 2]];
        let p0 = island_point(mesh, island, ids[0]);
        let p1 = island_point(mesh, island, ids[1]);
        let p2 = island_point(mesh, island, ids[2]);
        let n = cross(sub(p1, p0), sub(p2, p0));
        for &k in &ids {
            normals[k][0] += n[0];
            normals[k][1] += n[1];
            normals[k][2] += n[2];
        }
    }
    for n in &mut normals {
        *n = normalize(*n);
    }
    normals
}

fn transport(v: Vec3, from: Vec3, to: Vec3) -> Vec3 {
    let c = dot(from, to);
    let axis = cross(from, to);
    if c <= -1.0 + 1e-12 {
        return [-v[0], -v[1], -v[2]];
    }
    let k = 1.0 / (1.0 + c);
    let ax = cross(axis, v);
    let aav = cross(axis, ax);
    [
        v[0] + ax[0] + aav[0] * k,
        v[1] + ax[1] + aav[1] * k,
        v[2] + ax[2] + aav[2] * k,
    ]
}

pub fn expmap(
    mesh: &EditMesh,
    island: &Island,
    work: &mut WorkBudget,
) -> Result<SolvedUv, BevelError> {
    let n = island.vertex_of.len();
    let tris = &island.triangles;
    let normals = element_normals(mesh, island);
    let mut neighbors: Vec<Vec<usize>> = vec![Vec::new(); n];
    for t in (0..tris.len()).step_by(3) {
        for j in 0..3 {
            let a = tris[t + j];
            let b = tris[t + ((j + 1) % 3)];
            neighbors[a].push(b);
            neighbors[b].push(a);
        }
    }
    let mut centroid = [0.0; 3];
    let mut total = 0.0;
    for t in (0..tris.len()).step_by(3) {
        let p0 = island_point(mesh, island, tris[t]);
        let p1 = island_point(mesh, island, tris[t + 1]);
        let p2 = island_point(mesh, island, tris[t + 2]);
        let area = length(cross(sub(p1, p0), sub(p2, p0)));
        total += area;
        for c in 0..3 {
            centroid[c] += (area * (p0[c] + p1[c] + p2[c])) / 3.0;
        }
    }
    if !(total > 0.0) {
        return Err(BevelError {
            code: "model-degenerate",
            message: "the island has area".to_string(),
            detail_json: "{}".to_string(),
            hint: None,
        });
    }
    for c in 0..3 {
        centroid[c] /= total;
    }
    let mut seed = 0usize;
    let mut near = f64::INFINITY;
    for k in 0..n {
        let d = length(sub(island_point(mesh, island, k), centroid));
        if d < near {
            near = d;
            seed = k;
        }
    }
    let ns = normals[seed];
    let helper: Vec3 = if ns[0].abs() <= ns[1].abs() && ns[0].abs() <= ns[2].abs() {
        [1.0, 0.0, 0.0]
    } else if ns[1].abs() <= ns[2].abs() {
        [0.0, 1.0, 0.0]
    } else {
        [0.0, 0.0, 1.0]
    };
    let mut frames: Vec<Option<[Vec3; 2]>> = vec![None; n];
    let e1 = normalize(cross(helper, ns));
    frames[seed] = Some([e1, cross(ns, e1)]);
    let mut distance = vec![f64::INFINITY; n];
    let mut parent = vec![NONE; n];
    let mut done = vec![0u8; n];
    let mut uv = vec![0.0; 2 * n];
    distance[seed] = 0.0;

    // Binary min-heap of (distance, element), ties settled by lower element.
    let mut heap: Vec<(f64, usize)> = vec![(0.0, seed)];
    let less = |x: (f64, usize), y: (f64, usize)| x.0 < y.0 || (x.0 == y.0 && x.1 < y.1);
    let push = |heap: &mut Vec<(f64, usize)>, item: (f64, usize)| {
        heap.push(item);
        let mut i = heap.len() - 1;
        while i > 0 {
            let up = (i - 1) >> 1;
            if !less(heap[i], heap[up]) {
                break;
            }
            heap.swap(i, up);
            i = up;
        }
    };
    let pop = |heap: &mut Vec<(f64, usize)>| -> (f64, usize) {
        let top = heap[0];
        let last = heap.pop().unwrap();
        if !heap.is_empty() {
            heap[0] = last;
            let mut i = 0;
            loop {
                let l = 2 * i + 1;
                let r = l + 1;
                let mut m = i;
                if l < heap.len() && less(heap[l], heap[m]) {
                    m = l;
                }
                if r < heap.len() && less(heap[r], heap[m]) {
                    m = r;
                }
                if m == i {
                    break;
                }
                heap.swap(i, m);
                i = m;
            }
        }
        top
    };

    while !heap.is_empty() {
        let (d, k) = pop(&mut heap);
        if done[k] == 1 || d > distance[k] {
            continue;
        }
        done[k] = 1;
        work.spend(8.0)?;
        let from = parent[k];
        if from != NONE {
            let fu = from as usize;
            let [f1, f2] = frames[fu].unwrap();
            let nf = normals[fu];
            let step = sub(island_point(mesh, island, k), island_point(mesh, island, fu));
            let dn = dot(step, nf);
            let tangent = sub(step, [nf[0] * dn, nf[1] * dn, nf[2] * dn]);
            let projected = length(tangent);
            let s = if projected > 0.0 {
                length(step) / projected
            } else {
                0.0
            };
            uv[2 * k] = uv[2 * fu] + dot(tangent, f1) * s;
            uv[2 * k + 1] = uv[2 * fu + 1] + dot(tangent, f2) * s;
            let nk = normals[k];
            frames[k] = Some([transport(f1, nf, nk), transport(f2, nf, nk)]);
        }
        for &q in &neighbors[k] {
            if done[q] == 1 {
                continue;
            }
            let next = d + length(sub(
                island_point(mesh, island, q),
                island_point(mesh, island, k),
            ));
            if next < distance[q] {
                distance[q] = next;
                parent[q] = k as i32;
                push(&mut heap, (next, q));
            }
        }
    }
    Ok(SolvedUv {
        uv,
        iterations: 0,
        residual: 0.0,
    })
}

#[derive(Debug, Clone, Copy)]
pub struct TriangleSample {
    pub area3d: f64,
    pub area_uv: f64,
    pub l2: f64,
    pub linf: f64,
}

fn sample_triangle(q: [Vec3; 3], p: [Uv; 3]) -> TriangleSample {
    let area3d = length(cross(sub(q[1], q[0]), sub(q[2], q[0]))) * 0.5;
    let area_uv = signed_area(p[0], p[1], p[2]);
    if !(area_uv > 0.0) {
        return TriangleSample {
            area3d,
            area_uv,
            l2: f64::INFINITY,
            linf: f64::INFINITY,
        };
    }
    let [s0, s1, s2] = [p[0][0], p[1][0], p[2][0]];
    let [t0, t1, t2] = [p[0][1], p[1][1], p[2][1]];
    let inv2a = 1.0 / (2.0 * area_uv);
    let ss = [
        (q[0][0] * (t1 - t2) + q[1][0] * (t2 - t0) + q[2][0] * (t0 - t1)) * inv2a,
        (q[0][1] * (t1 - t2) + q[1][1] * (t2 - t0) + q[2][1] * (t0 - t1)) * inv2a,
        (q[0][2] * (t1 - t2) + q[1][2] * (t2 - t0) + q[2][2] * (t0 - t1)) * inv2a,
    ];
    let st = [
        (q[0][0] * (s2 - s1) + q[1][0] * (s0 - s2) + q[2][0] * (s1 - s0)) * inv2a,
        (q[0][1] * (s2 - s1) + q[1][1] * (s0 - s2) + q[2][1] * (s1 - s0)) * inv2a,
        (q[0][2] * (s2 - s1) + q[1][2] * (s0 - s2) + q[2][2] * (s1 - s0)) * inv2a,
    ];
    let a = dot(ss, ss);
    let b = dot(ss, st);
    let c = dot(st, st);
    let root = ((a - c) * (a - c) + 4.0 * b * b).sqrt();
    TriangleSample {
        area3d,
        area_uv,
        l2: ((a + c) * 0.5).sqrt(),
        linf: ((a + c + root) * 0.5).sqrt(),
    }
}

#[derive(Debug, Clone, Copy)]
pub struct IslandMetricsCore {
    pub area3d: f64,
    pub area_uv: f64,
    pub stretch_l2: f64,
    pub stretch_linf: f64,
    pub area_distortion: f64,
    pub flipped: usize,
    pub zero_area: usize,
}

pub fn metrics_of(samples: &[TriangleSample]) -> IslandMetricsCore {
    let mut area3d = 0.0;
    let mut area_uv = 0.0;
    for s in samples {
        area3d += s.area3d;
        area_uv += s.area_uv.max(0.0);
    }
    let norm = if area3d > 0.0 {
        (area_uv / area3d).sqrt()
    } else {
        0.0
    };
    let mut l2 = 0.0;
    let mut weight = 0.0;
    let mut linf = 0.0f64;
    let mut distortion = 1.0f64;
    let mut flipped = 0usize;
    let mut zero_area = 0usize;
    for s in samples {
        if !(s.area_uv > 0.0) {
            if s.area_uv < 0.0 {
                flipped += 1;
            } else {
                zero_area += 1;
            }
            if s.area3d > 0.0 {
                distortion = DISTORTION_CLIP;
            }
            continue;
        }
        l2 += s.l2 * s.l2 * s.area3d;
        weight += s.area3d;
        linf = linf.max(s.linf * norm);
        if s.area3d > 0.0 {
            let rho = (s.area_uv / area_uv) / (s.area3d / area3d);
            distortion = distortion.max(DISTORTION_CLIP.min(rho.max(1.0 / rho)));
        } else {
            distortion = DISTORTION_CLIP;
        }
    }
    IslandMetricsCore {
        area3d,
        area_uv,
        stretch_l2: if weight > 0.0 {
            (l2 / weight).sqrt() * norm
        } else {
            f64::INFINITY
        },
        stretch_linf: linf,
        area_distortion: distortion,
        flipped,
        zero_area,
    }
}

pub fn density_dispersion(samples: &[TriangleSample]) -> f64 {
    let mut weight = 0.0;
    let mut sum = 0.0;
    let mut squares = 0.0;
    for s in samples {
        if !(s.area3d > 0.0) || !(s.area_uv > 0.0) {
            continue;
        }
        let d = (s.area_uv / s.area3d).sqrt();
        weight += s.area3d;
        sum += d * s.area3d;
        squares += d * d * s.area3d;
    }
    if !(weight > 0.0) {
        return 0.0;
    }
    let mean = sum / weight;
    ((squares / weight - mean * mean).max(0.0)).sqrt() / mean
}

fn hull(points: &[Uv]) -> Vec<Uv> {
    let mut sorted = points.to_vec();
    sorted.sort_by(|a, b| a[0].total_cmp(&b[0]).then_with(|| a[1].total_cmp(&b[1])));
    if sorted.len() < 3 {
        return sorted;
    }
    let turn = |o: Uv, a: Uv, b: Uv| (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    let mut lower: Vec<Uv> = Vec::new();
    for &p in &sorted {
        while lower.len() >= 2 && turn(lower[lower.len() - 2], lower[lower.len() - 1], p) <= 0.0 {
            lower.pop();
        }
        lower.push(p);
    }
    let mut upper: Vec<Uv> = Vec::new();
    for &p in sorted.iter().rev() {
        while upper.len() >= 2 && turn(upper[upper.len() - 2], upper[upper.len() - 1], p) <= 0.0 {
            upper.pop();
        }
        upper.push(p);
    }
    lower.pop();
    upper.pop();
    lower.extend(upper);
    lower
}

pub fn orientation(points: &[Uv]) -> Uv {
    let h = hull(points);
    let mut best = [1.0, 0.0];
    let mut best_area = f64::INFINITY;
    let mut best_wide = true;
    for i in 0..h.len() {
        let a = h[i];
        let b = h[(i + 1) % h.len()];
        let len = ((b[0] - a[0]) * (b[0] - a[0]) + (b[1] - a[1]) * (b[1] - a[1])).sqrt();
        if !(len > 0.0) {
            continue;
        }
        let d = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
        let mut x0 = f64::INFINITY;
        let mut x1 = f64::NEG_INFINITY;
        let mut y0 = f64::INFINITY;
        let mut y1 = f64::NEG_INFINITY;
        for &p in &h {
            let x = p[0] * d[0] + p[1] * d[1];
            let y = d[0] * p[1] - d[1] * p[0];
            x0 = x0.min(x);
            x1 = x1.max(x);
            y0 = y0.min(y);
            y1 = y1.max(y);
        }
        let area = (x1 - x0) * (y1 - y0);
        if area < best_area * (1.0 - 1e-9) {
            best_area = area;
            best = d;
            best_wide = x1 - x0 >= y1 - y0;
        }
    }
    if best_wide {
        best
    } else {
        [-best[1], best[0]]
    }
}

/// Unit direction `[dx, dy]` of the minimal-area bounding rectangle for flat `[u0, v0, u1, v1, ...]` points.
pub fn orientation_2d_vec(points_uv: &[f64]) -> [f64; 2] {
    let pts: Vec<Uv> = points_uv
        .chunks_exact(2)
        .map(|pair| [pair[0], pair[1]])
        .collect();
    orientation(&pts)
}

/// Angle in radians (`atan2(dy, dx)`) of the minimal-area bounding rectangle for flat
/// `[u0, v0, u1, v1, ...]` points, wrapping `orientation` for `projectUv(..., 'longest')`.
pub fn orientation_2d(points_uv: &[f64]) -> f64 {
    let d = orientation_2d_vec(points_uv);
    atan2(d[1], d[0])
}

fn turned_area(points: &[Uv], d: Uv) -> f64 {
    let mut x0 = f64::INFINITY;
    let mut x1 = f64::NEG_INFINITY;
    let mut y0 = f64::INFINITY;
    let mut y1 = f64::NEG_INFINITY;
    for &p in points {
        let x = p[0] * d[0] + p[1] * d[1];
        let y = d[0] * p[1] - d[1] * p[0];
        x0 = x0.min(x);
        x1 = x1.max(x);
        y0 = y0.min(y);
        y1 = y1.max(y);
    }
    (x1 - x0) * (y1 - y0)
}

pub fn straight_orientation(mesh: &EditMesh, island: &Island, uv: &[Uv]) -> Uv {
    let fallback = orientation(uv);
    let mut sx = 0.0;
    let mut sy = 0.0;
    let mut total = 0.0;
    for &h in &island.boundary {
        let a = uv[island.element[&h]];
        let b = uv[island.element[&mesh.h_next[h as usize]]];
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let len = (dx * dx + dy * dy).sqrt();
        if !(len > 0.0) {
            continue;
        }
        let x = dx / len;
        let y = dy / len;
        let x2 = x * x - y * y;
        let y2 = 2.0 * x * y;
        sx += len * (x2 * x2 - y2 * y2);
        sy += len * (2.0 * x2 * y2);
        total += len;
    }
    let strength = (sx * sx + sy * sy).sqrt();
    if !(total > 0.0) || strength < STRAIGHT_SHARE * total {
        return fallback;
    }
    let phi = atan2(sy, sx) * 0.25;
    let d = [cos(phi), sin(phi)];
    if turned_area(uv, d) > STRAIGHT_GROWTH * turned_area(uv, fallback) {
        return fallback;
    }
    d
}

pub fn world_up(mesh: &EditMesh, island: &Island, uv: &[Uv]) -> (Uv, f64) {
    let mut sx = 0.0;
    let mut sy = 0.0;
    let mut total = 0.0;
    let tris = &island.triangles;
    for t in (0..tris.len()).step_by(3) {
        let ids = [tris[t], tris[t + 1], tris[t + 2]];
        let p0 = island_point(mesh, island, ids[0]);
        let p1 = island_point(mesh, island, ids[1]);
        let p2 = island_point(mesh, island, ids[2]);
        let q0 = uv[ids[0]];
        let q1 = uv[ids[1]];
        let q2 = uv[ids[2]];
        let e1 = sub(p1, p0);
        let e2 = sub(p2, p0);
        let n = cross(e1, e2);
        let doubled = length(n);
        if !(doubled > 0.0) {
            continue;
        }
        let area = doubled * 0.5;
        total += area;
        let nn = normalize(n);
        let ty = [-nn[1] * nn[0], 1.0 - nn[1] * nn[1], -nn[1] * nn[2]];
        let g11 = dot(e1, e1);
        let g12 = dot(e1, e2);
        let g22 = dot(e2, e2);
        let det = g11 * g22 - g12 * g12;
        if !(det > 0.0) {
            continue;
        }
        let r1 = dot(ty, e1);
        let r2 = dot(ty, e2);
        let a = (r1 * g22 - r2 * g12) / det;
        let b = (r2 * g11 - r1 * g12) / det;
        let vx = a * (q1[0] - q0[0]) + b * (q2[0] - q0[0]);
        let vy = a * (q1[1] - q0[1]) + b * (q2[1] - q0[1]);
        let len = (vx * vx + vy * vy).sqrt();
        if !(len > 0.0) {
            continue;
        }
        let weight = area * length(ty);
        sx += (weight * vx) / len;
        sy += (weight * vy) / len;
    }
    let norm = (sx * sx + sy * sy).sqrt();
    if total > 0.0 && norm > 0.0 {
        ([sx / norm, sy / norm], norm / total)
    } else {
        ([0.0, 1.0], 0.0)
    }
}

pub fn rotate_into(points: &mut [Uv], d: Uv) {
    for p in points.iter_mut() {
        let x = p[0] * d[0] + p[1] * d[1];
        let y = d[0] * p[1] - d[1] * p[0];
        p[0] = x;
        p[1] = y;
    }
}

pub fn bounds_of(points: &[Uv]) -> [f64; 4] {
    let mut x0 = f64::INFINITY;
    let mut y0 = f64::INFINITY;
    let mut x1 = f64::NEG_INFINITY;
    let mut y1 = f64::NEG_INFINITY;
    for &p in points {
        x0 = x0.min(p[0]);
        y0 = y0.min(p[1]);
        x1 = x1.max(p[0]);
        y1 = y1.max(p[1]);
    }
    [x0, y0, x1, y1]
}

pub fn samples_of(mesh: &EditMesh, island: &Island, uv: &[Uv]) -> Vec<TriangleSample> {
    let tris = &island.triangles;
    let mut out = Vec::with_capacity(tris.len() / 3);
    for t in (0..tris.len()).step_by(3) {
        let i0 = tris[t];
        let i1 = tris[t + 1];
        let i2 = tris[t + 2];
        out.push(sample_triangle(
            [
                island_point(mesh, island, i0),
                island_point(mesh, island, i1),
                island_point(mesh, island, i2),
            ],
            [uv[i0], uv[i1], uv[i2]],
        ));
    }
    out
}

pub fn channel_islands_faces(
    mesh: &EditMesh,
    channel: CornerChannelKind,
    faces_opt: Option<&[i32]>,
    work: &mut WorkBudget,
) -> Result<IslandsResult, BevelError> {
    let owned_faces;
    let faces: &[i32] = match faces_opt {
        Some(f) => f,
        None => {
            owned_faces = mesh.faces();
            &owned_faces
        }
    };
    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        for h in mesh.face_halves(f) {
            if mesh.corner(channel, h).is_none() {
                return Err(BevelError {
                    code: "model-precondition",
                    message: format!("every face has {}", channel.name()),
                    detail_json: format!("{{\"face\":{f},\"channel\":\"{}\"}}", channel.name()),
                    hint: Some(
                        "unwrap (m.uv.unwrap) or project (m.uv.project) the faces first".to_string(),
                    ),
                });
            }
        }
    }
    let same = |a: i32, b: i32| -> bool {
        let x = mesh.corner(channel, a).unwrap();
        let y = mesh.corner(channel, b).unwrap();
        x[0] == y[0] && x[1] == y[1]
    };
    islands_of(
        mesh,
        |h| {
            let t = h ^ 1;
            same(h, mesh.h_next[t as usize]) && same(mesh.h_next[h as usize], t)
        },
        work,
        faces_opt,
    )
}

pub fn channel_islands(
    mesh: &EditMesh,
    channel: CornerChannelKind,
    work: &mut WorkBudget,
) -> Result<IslandsResult, BevelError> {
    channel_islands_faces(mesh, channel, None, work)
}

/// Compact UV island partition for seam visibility auditing (`seam-visibility.ts`),
/// skipping ear-clipping triangulation and corner-element Union-Find.
#[derive(Debug, Clone)]
pub struct ChannelIslandsCompact {
    /// Length `mesh.face_high_water`: island index `0..islands` for alive faces, `NONE` otherwise.
    pub face_island: Vec<i32>,
    /// Per-island boundary half-edges (seam, island change, or mesh boundary) in canonical face/loop order.
    pub boundary_halves: Vec<Vec<i32>>,
    /// Number of faces belonging to each island.
    pub island_face_counts: Vec<u32>,
    /// Per-island UV bounds `[u_min, v_min, u_max, v_max]`.
    pub island_uv_bounds: Vec<[f64; 4]>,
}

/// Partition `mesh` into UV islands where adjacent faces share bit-identical corner values
/// on `channel`, without performing ear-clipping triangulation.
pub fn channel_islands_for_seams(
    mesh: &EditMesh,
    channel: CornerChannelKind,
) -> Result<ChannelIslandsCompact, BevelError> {
    let faces = mesh.faces();
    for &f in &faces {
        for h in mesh.face_halves(f) {
            if mesh.corner(channel, h).is_none() {
                return Err(BevelError {
                    code: "model-precondition",
                    message: format!("every face has {}", channel.name()),
                    detail_json: format!("{{\"face\":{f},\"channel\":\"{}\"}}", channel.name()),
                    hint: Some(
                        "unwrap (m.uv.unwrap) or project (m.uv.project) the faces first".to_string(),
                    ),
                });
            }
        }
    }

    let same = |a: i32, b: i32| -> bool {
        let x = mesh.corner(channel, a).unwrap();
        let y = mesh.corner(channel, b).unwrap();
        x[0] == y[0] && x[1] == y[1]
    };
    let joined = |h: i32| -> bool {
        let t = h ^ 1;
        same(h, mesh.h_next[t as usize]) && same(mesh.h_next[h as usize], t)
    };

    let fhw = mesh.face_high_water as usize;
    let mut face_local = vec![NONE; fhw];
    for (local_i, &f) in faces.iter().enumerate() {
        face_local[f as usize] = local_i as i32;
    }

    let mut face_sets = UnionFind::new(faces.len());
    for (fi, &f) in faces.iter().enumerate() {
        for h in mesh.face_halves(f) {
            let tf = mesh.h_face[(h ^ 1) as usize];
            if tf == NONE {
                continue;
            }
            let gi = face_local[tf as usize];
            if gi == NONE || !joined(h) {
                continue;
            }
            face_sets.union(fi, gi as usize);
        }
    }

    let mut root_to_island = vec![NONE; faces.len()];
    let mut face_island = vec![NONE; fhw];
    let mut island_faces: Vec<Vec<i32>> = Vec::new();
    let mut island_uv_bounds: Vec<[f64; 4]> = Vec::new();

    for (fi, &f) in faces.iter().enumerate() {
        let root = face_sets.find(fi);
        let idx = if root_to_island[root] != NONE {
            root_to_island[root] as usize
        } else {
            let next = island_faces.len();
            root_to_island[root] = next as i32;
            island_faces.push(Vec::new());
            island_uv_bounds.push([
                f64::INFINITY,
                f64::INFINITY,
                f64::NEG_INFINITY,
                f64::NEG_INFINITY,
            ]);
            next
        };
        face_island[f as usize] = idx as i32;
        island_faces[idx].push(f);
        let b = &mut island_uv_bounds[idx];
        for h in mesh.face_halves(f) {
            let uv = mesh.corner(channel, h).unwrap();
            let u = uv[0] as f64;
            let v = uv[1] as f64;
            if u < b[0] {
                b[0] = u;
            }
            if v < b[1] {
                b[1] = v;
            }
            if u > b[2] {
                b[2] = u;
            }
            if v > b[3] {
                b[3] = v;
            }
        }
    }

    let island_face_counts: Vec<u32> = island_faces.iter().map(|fs| fs.len() as u32).collect();
    let mut boundary_halves: Vec<Vec<i32>> = Vec::with_capacity(island_faces.len());
    for fs in &island_faces {
        let mut boundary = Vec::new();
        for &f in fs {
            let fi_island = face_island[f as usize];
            for h in mesh.face_halves(f) {
                let g = mesh.h_face[(h ^ 1) as usize];
                if g == NONE || !joined(h) || face_island[g as usize] != fi_island {
                    boundary.push(h);
                }
            }
        }
        boundary_halves.push(boundary);
    }

    Ok(ChannelIslandsCompact {
        face_island,
        boundary_halves,
        island_face_counts,
        island_uv_bounds,
    })
}

pub struct UvMeasurementReport {
    pub face_island: Vec<i32>,
    pub face_stretch: Vec<f32>,
    pub face_density: Vec<f32>,
    pub islands: Vec<(usize, IslandMetricsCore)>,
    pub stretch_l2: f64,
    pub stretch_linf: f64,
    pub area_distortion: f64,
    pub texel_density_dispersion: f64,
    pub flipped: usize,
    pub zero_area: usize,
}

pub fn measure_uv_full(
    mesh: &EditMesh,
    channel: CornerChannelKind,
) -> Result<UvMeasurementReport, BevelError> {
    let mut work = WorkBudget::unlimited();
    let found = channel_islands(mesh, channel, &mut work)?;
    let mut all_island_samples: Vec<Vec<TriangleSample>> = Vec::with_capacity(found.islands.len());
    let mut all_samples_flat: Vec<TriangleSample> = Vec::new();
    for island in &found.islands {
        let mut uv = vec![[0.0, 0.0]; island.vertex_of.len()];
        for (&h, &k) in &island.element {
            let v = mesh.corner(channel, h).unwrap();
            uv[k] = [v[0] as f64, v[1] as f64];
        }
        let s = samples_of(mesh, island, &uv);
        all_samples_flat.extend_from_slice(&s);
        all_island_samples.push(s);
    }
    let reports: Vec<(usize, IslandMetricsCore)> = all_island_samples
        .iter()
        .enumerate()
        .map(|(i, s)| (found.islands[i].faces.len(), metrics_of(s)))
        .collect();
    let mut area3d = 0.0;
    let mut l2 = 0.0;
    let mut stretch_linf = 0.0f64;
    let mut area_distortion = 1.0f64;
    let mut flipped = 0usize;
    let mut zero_area = 0usize;
    for &(_, r) in &reports {
        area3d += r.area3d;
        if r.stretch_l2.is_finite() {
            l2 += r.stretch_l2 * r.stretch_l2 * r.area3d;
        }
        stretch_linf = stretch_linf.max(r.stretch_linf);
        area_distortion = area_distortion.max(r.area_distortion);
        flipped += r.flipped;
        zero_area += r.zero_area;
    }

    let fh = mesh.face_high_water as usize;
    let mut face_stretch = vec![0.0f32; fh];
    let mut face_density = vec![0.0f32; fh];
    let mut weight = 0.0;
    let mut sum = 0.0;
    for s in &all_samples_flat {
        if !(s.area3d > 0.0) || !(s.area_uv > 0.0) {
            continue;
        }
        weight += s.area3d;
        sum += (s.area_uv / s.area3d).sqrt() * s.area3d;
    }
    let mean = if weight > 0.0 { sum / weight } else { 0.0 };
    for (i, island) in found.islands.iter().enumerate() {
        let list = &all_island_samples[i];
        let r = reports[i].1;
        let norm = if r.area3d > 0.0 {
            (r.area_uv / r.area3d).sqrt()
        } else {
            0.0
        };
        let mut t = 0usize;
        for &f in &island.faces {
            let mut stretch = 0.0f64;
            let mut fa3 = 0.0;
            let mut fau = 0.0;
            let mut broken = false;
            let ntris = mesh.f_len[f as usize] as usize - 2;
            for _ in 0..ntris {
                let s = list[t];
                t += 1;
                if !(s.area_uv > 0.0) {
                    broken = true;
                } else {
                    stretch = stretch.max(s.linf * norm);
                }
                fa3 += s.area3d;
                fau += s.area_uv.max(0.0);
            }
            face_stretch[f as usize] = if broken { f32::INFINITY } else { stretch as f32 };
            face_density[f as usize] = if broken || !(fa3 > 0.0) || !(mean > 0.0) {
                0.0
            } else {
                ((fau / fa3).sqrt() / mean) as f32
            };
        }
    }

    Ok(UvMeasurementReport {
        face_island: found.face_island,
        face_stretch,
        face_density,
        islands: reports,
        stretch_l2: if area3d > 0.0 {
            (l2 / area3d).sqrt()
        } else {
            0.0
        },
        stretch_linf,
        area_distortion,
        texel_density_dispersion: density_dispersion(&all_samples_flat),
        flipped,
        zero_area,
    })
}

pub fn uv_self_overlaps_full(
    mesh: &EditMesh,
    channel: CornerChannelKind,
) -> Result<Vec<usize>, BevelError> {
    let mut work = WorkBudget::unlimited();
    let found = channel_islands(mesh, channel, &mut work)?;
    let mut out = Vec::with_capacity(found.islands.len());
    for island in &found.islands {
        let mut flat = vec![0.0; island.vertex_of.len() * 2];
        for (&h, &k) in &island.element {
            let v = mesh.corner(channel, h).unwrap();
            flat[2 * k] = v[0] as f64;
            flat[2 * k + 1] = v[1] as f64;
        }
        out.push(overlap_pairs(&island.triangles, &flat));
    }
    Ok(out)
}

fn rectify(
    mesh: &EditMesh,
    island: &Island,
    work: &mut WorkBudget,
) -> Result<Option<Vec<f64>>, BevelError> {
    work.spend((island.faces.len() * 4) as f64)?;
    let mut face_set: BTreeSet<i32> = BTreeSet::new();
    for &f in &island.faces {
        if mesh.f_len[f as usize] != 4 {
            return Ok(None);
        }
        face_set.insert(f);
    }
    let mut coord: BTreeMap<usize, [i32; 2]> = BTreeMap::new();
    let set = |coord: &mut BTreeMap<usize, [i32; 2]>, k: usize, c: [i32; 2]| -> bool {
        if let Some(&old) = coord.get(&k) {
            old == c
        } else {
            coord.insert(k, c);
            true
        }
    };
    let boundary: BTreeSet<i32> = island.boundary.iter().copied().collect();
    let mut done: BTreeSet<i32> = BTreeSet::new();
    let first = island.faces[0];
    let h0 = mesh.face_halves(first);
    let unit = [[0, 0], [1, 0], [1, 1], [0, 1]];
    for i in 0..4 {
        set(&mut coord, island.element[&h0[i]], unit[i]);
    }
    let mut queue = std::collections::VecDeque::new();
    queue.push_back(first);
    done.insert(first);
    while let Some(f) = queue.pop_front() {
        let halves = mesh.face_halves(f);
        for i in 0..4 {
            let h = halves[i];
            let g = mesh.h_face[(h ^ 1) as usize];
            if !face_set.contains(&g) || done.contains(&g) || boundary.contains(&h) {
                continue;
            }
            let a = coord[&island.element[&h]];
            let b = coord[&island.element[&halves[(i + 1) % 4]]];
            let y = coord[&island.element[&halves[(i + 2) % 4]]];
            let step = [y[0] - b[0], y[1] - b[1]];
            let gh = mesh.face_halves(g);
            let Some(j) = gh.iter().position(|&x| x == (h ^ 1)) else {
                return Ok(None);
            };
            let ok1 = set(&mut coord, island.element[&gh[j]], b)
                && set(&mut coord, island.element[&gh[(j + 1) % 4]], a);
            let ok2 = set(
                &mut coord,
                island.element[&gh[(j + 2) % 4]],
                [a[0] - step[0], a[1] - step[1]],
            ) && set(
                &mut coord,
                island.element[&gh[(j + 3) % 4]],
                [b[0] - step[0], b[1] - step[1]],
            );
            if !ok1 || !ok2 {
                return Ok(None);
            }
            done.insert(g);
            queue.push_back(g);
        }
    }
    if done.len() != island.faces.len() {
        return Ok(None);
    }
    let mut sums: BTreeMap<(u8, i32), (f64, usize)> = BTreeMap::new();
    for &f in &island.faces {
        let halves = mesh.face_halves(f);
        for i in 0..4 {
            let h = halves[i];
            let hn = halves[(i + 1) % 4];
            let a = coord[&island.element[&h]];
            let b = coord[&island.element[&hn]];
            let along = if a[1] == b[1] { 0u8 } else { 1u8 };
            let at = if along == 0 {
                a[0].min(b[0])
            } else {
                a[1].min(b[1])
            };
            let p = mesh.position(mesh.h_vert[h as usize]);
            let q = mesh.position(mesh.h_vert[hn as usize]);
            let entry = sums.entry((along, at)).or_insert((0.0, 0));
            entry.0 += length(sub(q, p));
            entry.1 += 1;
        }
    }
    let axis = |along: u8, lo: i32, hi: i32| -> Option<BTreeMap<i32, f64>> {
        let mut out = BTreeMap::new();
        let mut run = 0.0;
        out.insert(lo, 0.0);
        for k in lo..hi {
            let &(s, cnt) = sums.get(&(along, k))?;
            run += s / (cnt as f64);
            out.insert(k + 1, run);
        }
        Some(out)
    };
    let mut u_lo = i32::MAX;
    let mut u_hi = i32::MIN;
    let mut v_lo = i32::MAX;
    let mut v_hi = i32::MIN;
    for &[i, j] in coord.values() {
        u_lo = u_lo.min(i);
        u_hi = u_hi.max(i);
        v_lo = v_lo.min(j);
        v_hi = v_hi.max(j);
    }
    let (Some(us), Some(vs)) = (axis(0, u_lo, u_hi), axis(1, v_lo, v_hi)) else {
        return Ok(None);
    };
    let mut out = vec![0.0; island.vertex_of.len() * 2];
    for (&k, &[i, j]) in &coord {
        out[2 * k] = us[&i];
        out[2 * k + 1] = vs[&j];
    }
    Ok(Some(out))
}

struct Refinement {
    status: &'static str,
    iterations: usize,
    flipped_before: usize,
    energy_before: f64,
    energy_after: f64,
    overlaps: usize,
    uv: Vec<Uv>,
    metrics: IslandMetricsCore,
}

fn refine_island(
    mesh: &EditMesh,
    island: &Island,
    uv: &[Uv],
    metrics: IslandMetricsCore,
    work: &mut WorkBudget,
) -> Result<Refinement, BevelError> {
    let mut flat = vec![0.0; 2 * uv.len()];
    for (k, &p) in uv.iter().enumerate() {
        flat[2 * k] = p[0];
        flat[2 * k + 1] = p[1];
    }
    let loops = boundary_loops(mesh, island);
    let points: Vec<Vec3> = (0..island.vertex_of.len())
        .map(|k| island_point(mesh, island, k))
        .collect();
    let shape = SlimIsland {
        points: &points,
        triangles: &island.triangles,
        disk: if loops.len() == 1 {
            Some(&loops[0])
        } else {
            None
        },
    };
    work.spend((island.triangles.len() * 2) as f64)?;
    let overlaps_before = overlap_pairs(&island.triangles, &flat);
    let energy_before = slim_energy(&shape, &flat);
    let flipped_before = metrics.flipped + metrics.zero_area;
    let kept = |status: &'static str, iterations: usize, energy_after: f64| Refinement {
        status,
        iterations,
        flipped_before,
        energy_before,
        energy_after,
        overlaps: overlaps_before,
        uv: uv.to_vec(),
        metrics,
    };
    let Some(refined) = slim(&shape, &flat, work, None, None)? else {
        return Ok(kept("unavailable", 0, energy_before));
    };
    let (cand_uv, _) = oriented(island, &refined.uv);
    let cand_metrics = metrics_of(&samples_of(mesh, island, &cand_uv));
    let mut cand_flat = vec![0.0; 2 * cand_uv.len()];
    for (k, &p) in cand_uv.iter().enumerate() {
        cand_flat[2 * k] = p[0];
        cand_flat[2 * k + 1] = p[1];
    }
    let overlaps_after = overlap_pairs(&island.triangles, &cand_flat);
    let verdict = accept_refinement(
        LayoutFacts {
            energy: energy_before,
            flipped: flipped_before,
            overlaps: overlaps_before,
            area_distortion: metrics.area_distortion,
        },
        LayoutFacts {
            energy: refined.energy,
            flipped: cand_metrics.flipped + cand_metrics.zero_area,
            overlaps: overlaps_after,
            area_distortion: cand_metrics.area_distortion,
        },
    );
    if verdict != RefineVerdict::Accepted {
        return Ok(kept(verdict.as_str(), refined.iterations, energy_before));
    }
    Ok(Refinement {
        status: "accepted",
        iterations: refined.iterations,
        flipped_before,
        energy_before,
        energy_after: refined.energy,
        overlaps: overlaps_after,
        uv: cand_uv,
        metrics: cand_metrics,
    })
}

pub struct UnwrapIslandReport {
    pub faces: usize,
    pub core: IslandMetricsCore,
    pub iterations: usize,
    pub residual: f64,
    pub refine_fields: Option<UnwrapIslandRefine>,
}

pub struct UnwrapIslandRefine {
    pub overlaps: usize,
    pub refine_status: &'static str,
    pub refine_iterations: usize,
    pub flipped_before: usize,
    pub energy_before: Option<f64>,
    pub energy_after: Option<f64>,
}

pub struct UnwrapJobOutput {
    pub corner_uvs: Vec<u8>,
    pub face_island: Vec<i32>,
    pub islands: Vec<UnwrapIslandReport>,
    pub metrics_json: String,
    pub work_spent: f64,
}

pub struct UnwrapMeshOutput {
    pub face_island: Vec<i32>,
    pub islands: Vec<UnwrapIslandReport>,
    pub metrics_json: String,
    pub work_spent: f64,
}

struct UnwrapCoreOutput {
    islands_topo: Vec<Island>,
    placed: Vec<Vec<Uv>>,
    face_island: Vec<i32>,
    reports: Vec<UnwrapIslandReport>,
    metrics_json: String,
    work_spent: f64,
}

fn validate_unwrap_params(params: &UnwrapJobParams) -> Result<(), BevelError> {
    if !(params.tolerance > 0.0 && params.tolerance < 1.0) {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "tolerance is in (0, 1)".to_string(),
            detail_json: format!("{{\"tolerance\":{}}}", fmt_f64(params.tolerance)),
            hint: None,
        });
    }
    if let Some(max_it) = params.max_iterations {
        if max_it < 1 {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "maxIterations is an integer >= 1".to_string(),
                detail_json: format!("{{\"maxIterations\":{max_it}}}"),
                hint: None,
            });
        }
    }
    Ok(())
}

fn unwrap_mesh_core(
    mesh: &EditMesh,
    faces_opt: Option<&[i32]>,
    params: &UnwrapJobParams,
    work: &mut WorkBudget,
) -> Result<UnwrapCoreOutput, BevelError> {
    validate_unwrap_params(params)?;
    let found = islands_of(
        mesh,
        |h| (mesh.e_flags[(h >> 1) as usize] & EDGE_SEAM) == 0,
        work,
        faces_opt,
    )?;
    let islands = found.islands;
    let face_island = found.face_island;
    let mut placed: Vec<Vec<Uv>> = Vec::with_capacity(islands.len());
    let mut reports: Vec<UnwrapIslandReport> = Vec::with_capacity(islands.len());
    let mut all_samples: Vec<TriangleSample> = Vec::new();
    let mut iterations = 0usize;
    let mut residual = 0.0f64;
    let mut fallbacks = 0usize;
    let mut rectified = 0usize;
    let mut rectify_fallbacks = 0usize;
    let mut ref_accepted = 0usize;
    let mut ref_rejected = 0usize;
    let mut ref_unavailable = 0usize;
    let mut ref_repaired = 0usize;
    let mut ref_iterations = 0usize;
    let mut ref_before = 0.0f64;
    let mut ref_after = 0.0f64;
    let mut ref_weight = 0.0f64;

    for (index, island) in islands.iter().enumerate() {
        let mut start_opt: Option<SolvedUv> = None;
        if params.method != UnwrapMethod::Expmap && params.start_expmap {
            match expmap(mesh, island, work) {
                Ok(s) => start_opt = Some(s),
                Err(e) if e.code == "model-degenerate" => {}
                Err(e) => return Err(e),
            }
        }
        let mut grid: Option<Vec<f64>> = None;
        if params.method == UnwrapMethod::Rectify {
            grid = rectify(mesh, island, work)?;
            if grid.is_none() {
                rectify_fallbacks += 1;
            } else {
                rectified += 1;
            }
        }
        let mut solved = if let Some(ref g) = grid {
            SolvedUv {
                uv: g.clone(),
                iterations: 0,
                residual: 0.0,
            }
        } else if params.method == UnwrapMethod::Expmap {
            expmap(mesh, island, work)?
        } else {
            lscm(
                mesh,
                island,
                index,
                params,
                work,
                start_opt.as_ref().map(|s| s.uv.as_slice()),
            )?
        };
        let (mut uv, mut signed) = oriented(island, &solved.uv);
        let mut raw = metrics_of(&samples_of(mesh, island, &uv));
        if let Some(ref st) = start_opt {
            if grid.is_none() {
                let (other_uv, other_signed) = oriented(island, &st.uv);
                let alt = metrics_of(&samples_of(mesh, island, &other_uv));
                let bad_alt = alt.flipped + alt.zero_area;
                let bad_raw = raw.flipped + raw.zero_area;
                if bad_alt < bad_raw
                    || (bad_alt == bad_raw
                        && raw.area_distortion >= FALLBACK_DISTORTION
                        && alt.area_distortion < raw.area_distortion)
                {
                    solved = SolvedUv {
                        uv: st.uv.clone(),
                        iterations: solved.iterations,
                        residual: st.residual,
                    };
                    uv = other_uv;
                    signed = other_signed;
                    raw = alt;
                    fallbacks += 1;
                }
            }
        }
        if !(signed.abs() > 0.0) || !(raw.area3d > 0.0) {
            return Err(island_failure(
                "model-degenerate",
                "every island keeps a positive area in 3D and in UV",
                mesh,
                island,
                index,
                "the island is flat or collapsed; repair the faces or exclude them from the unwrap",
            ));
        }
        let mut refinement: Option<Refinement> = None;
        if params.refine_slim && grid.is_none() {
            let r = refine_island(mesh, island, &uv, raw, work)?;
            if r.status == "accepted" {
                uv = r.uv.clone();
                raw = r.metrics;
                signed = raw.area_uv;
                ref_accepted += 1;
                ref_iterations += r.iterations;
                if r.flipped_before > 0 {
                    ref_repaired += 1;
                } else {
                    ref_before += r.energy_before * raw.area3d;
                    ref_after += r.energy_after * raw.area3d;
                    ref_weight += raw.area3d;
                }
            } else if r.status == "unavailable" {
                ref_unavailable += 1;
            } else {
                ref_rejected += 1;
            }
            refinement = Some(r);
        }
        let k = (raw.area3d / signed.abs()).sqrt();
        for p in &mut uv {
            p[0] *= k;
            p[1] *= k;
        }
        let orient = orientation(&uv);
        rotate_into(&mut uv, orient);
        let samples = samples_of(mesh, island, &uv);
        all_samples.extend_from_slice(&samples);
        let core = metrics_of(&samples);
        placed.push(uv);
        let refine_fields = if params.refine_slim {
            Some(match refinement {
                Some(ref r) => UnwrapIslandRefine {
                    overlaps: r.overlaps,
                    refine_status: r.status,
                    refine_iterations: if r.status == "accepted" {
                        r.iterations
                    } else {
                        0
                    },
                    flipped_before: r.flipped_before,
                    energy_before: if r.energy_before.is_finite() {
                        Some(r.energy_before)
                    } else {
                        None
                    },
                    energy_after: Some(r.energy_after),
                },
                None => UnwrapIslandRefine {
                    overlaps: 0,
                    refine_status: "rectified",
                    refine_iterations: 0,
                    flipped_before: 0,
                    energy_before: None,
                    energy_after: None,
                },
            })
        } else {
            None
        };
        reports.push(UnwrapIslandReport {
            faces: island.faces.len(),
            core,
            iterations: solved.iterations,
            residual: solved.residual,
            refine_fields,
        });
        iterations += solved.iterations;
        residual = residual.max(solved.residual);
    }

    let mut extent = 0.0f64;
    for uv in &placed {
        let [x0, y0, x1, y1] = bounds_of(uv);
        extent = extent.max(x1 - x0).max(y1 - y0);
    }
    let gap = extent * 0.05;
    let mut cursor = 0.0;
    for uv in &mut placed {
        let [x0, y0, x1, _] = bounds_of(uv);
        for p in uv.iter_mut() {
            p[0] += cursor - x0;
            p[1] -= y0;
        }
        cursor += x1 - x0 + gap;
    }

    let mut area3d = 0.0;
    let mut l2 = 0.0;
    let mut linf = 0.0f64;
    let mut distortion = 1.0f64;
    let mut flipped = 0usize;
    let mut zero_area = 0usize;
    for r in &reports {
        area3d += r.core.area3d;
        l2 += r.core.stretch_l2 * r.core.stretch_l2 * r.core.area3d;
        linf = linf.max(r.core.stretch_linf);
        distortion = distortion.max(r.core.area_distortion);
        flipped += r.core.flipped;
        zero_area += r.core.zero_area;
    }
    let stretch_l2 = if area3d > 0.0 {
        (l2 / area3d).sqrt()
    } else {
        0.0
    };
    let face_total = faces_opt.map_or_else(|| mesh.face_count(), |f| f.len());
    let disp = density_dispersion(&all_samples);
    let mut m_entries = vec![
        format!("\"islands\":{}", islands.len()),
        format!("\"faces\":{face_total}"),
        format!("\"iterations\":{iterations}"),
        format!("\"residual\":{}", fmt_f64(residual)),
        format!("\"stretchL2\":{}", fmt_f64(stretch_l2)),
        format!("\"stretchLinf\":{}", fmt_f64(linf)),
        format!("\"areaDistortion\":{}", fmt_f64(distortion)),
        format!("\"texelDensityDispersion\":{}", fmt_f64(disp)),
        format!("\"flipped\":{flipped}"),
        format!("\"zeroArea\":{zero_area}"),
    ];
    if params.start_expmap {
        m_entries.push(format!("\"fallbacks\":{fallbacks}"));
    }
    if params.method == UnwrapMethod::Rectify {
        m_entries.push(format!("\"rectified\":{rectified}"));
        m_entries.push(format!("\"rectifyFallbacks\":{rectify_fallbacks}"));
    }
    if params.refine_slim {
        let total_overlaps: usize = reports
            .iter()
            .map(|r| r.refine_fields.as_ref().map_or(0, |f| f.overlaps))
            .sum();
        let eb = if ref_weight > 0.0 {
            ref_before / ref_weight
        } else {
            0.0
        };
        let ea = if ref_weight > 0.0 {
            ref_after / ref_weight
        } else {
            0.0
        };
        m_entries.push(format!("\"refined\":{ref_accepted}"));
        m_entries.push(format!("\"refineRejected\":{ref_rejected}"));
        m_entries.push(format!("\"refineUnavailable\":{ref_unavailable}"));
        m_entries.push(format!("\"refineRepaired\":{ref_repaired}"));
        m_entries.push(format!("\"refineIterations\":{ref_iterations}"));
        m_entries.push(format!("\"overlaps\":{total_overlaps}"));
        m_entries.push(format!("\"energyBefore\":{}", fmt_f64(eb)));
        m_entries.push(format!("\"energyAfter\":{}", fmt_f64(ea)));
    }
    let metrics_json = format!("{{{}}}", m_entries.join(","));

    Ok(UnwrapCoreOutput {
        islands_topo: islands,
        placed,
        face_island,
        reports,
        metrics_json,
        work_spent: work.units,
    })
}

/// Unwrap directly in-place on `mesh` into `channel` with zero FXEM round-trip.
/// When `params.start_expmap` is `false`, no silent fallback is permitted on LSCM failure.
pub fn run_unwrap_mesh_full(
    mesh: &mut EditMesh,
    faces: Option<&[i32]>,
    channel: CornerChannelKind,
    params: &UnwrapJobParams,
    work: &mut WorkBudget,
) -> Result<UnwrapMeshOutput, BevelError> {
    let out = unwrap_mesh_core(mesh, faces, params, work)?;
    for (idx, island) in out.islands_topo.iter().enumerate() {
        let uv = &out.placed[idx];
        for (&h, &k) in &island.element {
            mesh.set_corner(channel, h, &[uv[k][0] as f32, uv[k][1] as f32]);
        }
    }
    Ok(UnwrapMeshOutput {
        face_island: out.face_island,
        islands: out.reports,
        metrics_json: out.metrics_json,
        work_spent: out.work_spent,
    })
}

pub fn run_unwrap_job_full(
    fxem_bytes: &[u8],
    params: &UnwrapJobParams,
    work: &mut WorkBudget,
) -> Result<UnwrapJobOutput, BevelError> {
    validate_unwrap_params(params)?;
    let mesh = decode_fxem(fxem_bytes)?;
    let out = unwrap_mesh_core(&mesh, None, params, work)?;
    let corner_uvs = encode_corner_uvs(&mesh, |h| {
        let idx = out.face_island[mesh.h_face[h as usize] as usize] as usize;
        out.placed[idx][out.islands_topo[idx].element[&h]]
    });
    Ok(UnwrapJobOutput {
        corner_uvs,
        face_island: out.face_island,
        islands: out.reports,
        metrics_json: out.metrics_json,
        work_spent: out.work_spent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dmath::{cos as dcos, sin as dsin};
    use crate::ops::primitives::{append_box, Attribution};

    #[test]
    fn channel_islands_for_seams_matches_full_channel_islands_on_seamed_mesh_and_holes() {
        let mut mesh = EditMesh::new();
        // Build a 2x1 strip of two quads sharing an interior edge, then split UVs along that edge
        // on one test and share UVs on another.
        let v0 = mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = mesh.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = mesh.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v3 = mesh.add_vertex(0.0, 1.0, 0.0).unwrap();
        let v4 = mesh.add_vertex(2.0, 0.0, 0.0).unwrap();
        let v5 = mesh.add_vertex(2.0, 1.0, 0.0).unwrap();
        let v6 = mesh.add_vertex(3.0, 0.0, 0.0).unwrap();
        let v7 = mesh.add_vertex(3.0, 1.0, 0.0).unwrap();

        let f0 = mesh.add_face(&[v0, v1, v2, v3], 0).unwrap();
        let f_hole = mesh.add_face(&[v1, v4, v5, v2], 0).unwrap();
        let f2 = mesh.add_face(&[v4, v6, v7, v5], 0).unwrap();
        // Delete middle face and re-add to create a free-list hole in face IDs.
        mesh.remove_face(f_hole);
        let f1 = mesh.add_face(&[v1, v4, v5, v2], 0).unwrap();
        let _ = f1;

        // Island 0: f0 and f1 share UVs along v1-v2.
        for (h, uv) in mesh.face_halves(f0).into_iter().zip([
            [0.0f32, 0.0],
            [0.25, 0.0],
            [0.25, 0.5],
            [0.0, 0.5],
        ]) {
            mesh.set_corner(CornerChannelKind::Uv0, h, &uv);
        }
        for (h, uv) in mesh.face_halves(f1).into_iter().zip([
            [0.25f32, 0.0],
            [0.5, 0.0],
            [0.5, 0.5],
            [0.25, 0.5],
        ]) {
            mesh.set_corner(CornerChannelKind::Uv0, h, &uv);
        }
        // Island 1: f2 has disconnected UVs (shifted to [0.6, 0.9] x [0.1, 0.6]), creating a seam along v4-v5.
        for (h, uv) in mesh.face_halves(f2).into_iter().zip([
            [0.6f32, 0.1],
            [0.9, 0.1],
            [0.9, 0.6],
            [0.6, 0.6],
        ]) {
            mesh.set_corner(CornerChannelKind::Uv0, h, &uv);
        }

        let compact = channel_islands_for_seams(&mesh, CornerChannelKind::Uv0).unwrap();
        let mut work = WorkBudget::unlimited();
        let full = channel_islands(&mesh, CornerChannelKind::Uv0, &mut work).unwrap();

        assert_eq!(compact.face_island, full.face_island);
        assert_eq!(compact.boundary_halves.len(), full.islands.len());
        assert_eq!(compact.boundary_halves.len(), 2);
        for i in 0..full.islands.len() {
            assert_eq!(compact.boundary_halves[i], full.islands[i].boundary);
            assert_eq!(compact.island_face_counts[i] as usize, full.islands[i].faces.len());
        }
        assert_eq!(compact.island_face_counts, vec![2, 1]);
        assert!((compact.island_uv_bounds[0][0] - 0.0).abs() < 1e-6);
        assert!((compact.island_uv_bounds[0][2] - 0.5).abs() < 1e-6);
        assert!((compact.island_uv_bounds[1][0] - 0.6).abs() < 1e-6);
        assert!((compact.island_uv_bounds[1][3] - 0.6).abs() < 1e-6);
    }

    #[test]
    fn channel_islands_for_seams_rejects_missing_uv_channel() {
        let mut mesh = EditMesh::new();
        append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let err = channel_islands_for_seams(&mesh, CornerChannelKind::Uv0).unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert_eq!(err.message, "every face has uv0");
        assert!(err.detail_json.contains("\"channel\":\"uv0\""));
    }

    #[test]
    fn orientation_2d_finds_longest_axis_and_handles_degenerate_inputs() {
        // 4x1 rectangle rotated by +30 degrees (pi/6).
        let theta = std::f64::consts::FRAC_PI_6;
        let (ct, st) = (dcos(theta), dsin(theta));
        let rect = [(-2.0, -0.5), (2.0, -0.5), (2.0, 0.5), (-2.0, 0.5)];
        let mut flat = Vec::with_capacity(8);
        for &(x, y) in &rect {
            flat.push(x * ct - y * st);
            flat.push(x * st + y * ct);
        }
        let dir = orientation_2d_vec(&flat);
        let angle = orientation_2d(&flat);
        assert!((dcos(angle) - dir[0]).abs() < 1e-12);
        assert!((dsin(angle) - dir[1]).abs() < 1e-12);
        // Unit direction is parallel to (ct, st) (up to 180 deg sign flip).
        let align = (dir[0] * ct + dir[1] * st).abs();
        assert!((align - 1.0).abs() < 1e-9, "expected alignment ~1, got {align}");

        // Degenerate / empty inputs return +u (angle 0).
        assert_eq!(orientation_2d_vec(&[]), [1.0, 0.0]);
        assert_eq!(orientation_2d(&[]), 0.0);
        assert_eq!(orientation_2d(&[1.0, 2.0]), 0.0);
    }
}
