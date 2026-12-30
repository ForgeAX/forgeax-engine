//! Full-contract automatic UV charting (`uv.chart`) matching `packages/modeling/src/compute/chart-ts.ts`.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::dmath::cos;
use crate::mesh::geom::{dot, face_area, face_centroid, face_normal, length, normalize, sub, Vec3};
use crate::mesh::{EditMesh, EDGE_SEAM, NONE};
use crate::ops::bevel_full::BevelError;
use crate::uv::fxem::decode_fxem;
use crate::uv::sparse_full::WorkBudget;
use crate::uv::unwrap_full::{expmap, islands_of, samples_of, Island, DISTORTION_CLIP};

const NORMAL_WEIGHT: f64 = 2.0;
const MAX_DISTORTION_FACTOR: f64 = 4.0;
const STAGES: [f64; 4] = [0.125, 0.25, 0.5, 1.0];
const DISK_ROUNDS: usize = 8;

/// Binary min-heap of `(key, id)` with ties settled by lower `id`.
struct MinHeap {
    keys: Vec<f64>,
    ids: Vec<usize>,
}

impl MinHeap {
    fn new() -> Self {
        Self {
            keys: Vec::new(),
            ids: Vec::new(),
        }
    }

    fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    #[inline]
    fn less(&self, i: usize, j: usize) -> bool {
        let a = self.keys[i];
        let b = self.keys[j];
        a < b || (a == b && self.ids[i] < self.ids[j])
    }

    fn swap(&mut self, i: usize, j: usize) {
        self.keys.swap(i, j);
        self.ids.swap(i, j);
    }

    fn push(&mut self, key: f64, id: usize) {
        self.keys.push(key);
        self.ids.push(id);
        let mut i = self.keys.len() - 1;
        while i > 0 && self.less(i, (i - 1) >> 1) {
            let p = (i - 1) >> 1;
            self.swap(i, p);
            i = p;
        }
    }

    fn pop(&mut self) -> (f64, usize) {
        let top = (self.keys[0], self.ids[0]);
        let key = self.keys.pop().unwrap();
        let id = self.ids.pop().unwrap();
        if !self.keys.is_empty() {
            self.keys[0] = key;
            self.ids[0] = id;
            let mut i = 0;
            loop {
                let l = 2 * i + 1;
                let mut m = i;
                if l < self.keys.len() && self.less(l, m) {
                    m = l;
                }
                if l + 1 < self.keys.len() && self.less(l + 1, m) {
                    m = l + 1;
                }
                if m == i {
                    break;
                }
                self.swap(i, m);
                i = m;
            }
        }
        top
    }
}

struct FaceGraph {
    count: usize,
    start: Vec<usize>,
    next: Vec<usize>,
    cost: Vec<f64>,
    normal: Vec<Vec3>,
    area: Vec<f64>,
    bounded: Vec<u8>,
}

#[inline]
fn is_hard(mesh: &EditMesh, h: i32) -> bool {
    mesh.h_face[(h ^ 1) as usize] == NONE || (mesh.e_flags[(h >> 1) as usize] & EDGE_SEAM) != 0
}

fn build_face_graph(mesh: &EditMesh) -> FaceGraph {
    let count = mesh.face_high_water as usize;
    let centroid: Vec<Vec3> = (0..count).map(|f| face_centroid(mesh, f as i32)).collect();
    let normal: Vec<Vec3> = (0..count).map(|f| face_normal(mesh, f as i32)).collect();
    let area: Vec<f64> = (0..count).map(|f| face_area(mesh, f as i32)).collect();
    let mut start = vec![0usize; count + 1];
    let mut next = Vec::new();
    let mut cost = Vec::new();
    let mut bounded = vec![0u8; count];
    for f in 0..count {
        start[f] = next.len();
        for h in mesh.face_halves(f as i32) {
            if is_hard(mesh, h) {
                bounded[f] = 1;
                continue;
            }
            let g = mesh.h_face[(h ^ 1) as usize] as usize;
            let turn = 1.0 - dot(normal[f], normal[g]);
            next.push(g);
            cost.push(length(sub(centroid[f], centroid[g])) * (1.0 + NORMAL_WEIGHT * turn));
        }
    }
    start[count] = next.len();
    FaceGraph {
        count,
        start,
        next,
        cost,
        normal,
        area,
        bounded,
    }
}

fn grow(
    graph: &FaceGraph,
    sources: &[usize],
    distance: &mut [f64],
    label: &mut [i32],
    work: &mut WorkBudget,
    base: i32,
    within: Option<(&[i32], i32)>,
) -> Result<(), BevelError> {
    let mut heap = MinHeap::new();
    for (i, &s) in sources.iter().enumerate() {
        distance[s] = 0.0;
        label[s] = base + i as i32;
        heap.push(0.0, s);
    }
    while !heap.is_empty() {
        let (d, f) = heap.pop();
        if d > distance[f] {
            continue;
        }
        work.spend(4.0)?;
        for k in graph.start[f]..graph.start[f + 1] {
            let g = graph.next[k];
            if let Some((w_arr, reg)) = within {
                if w_arr[g] != reg {
                    continue;
                }
            }
            let nd = d + graph.cost[k];
            if nd < distance[g] {
                distance[g] = nd;
                label[g] = label[f];
                heap.push(nd, g);
            }
        }
    }
    Ok(())
}

fn graph_components(graph: &FaceGraph) -> Vec<i32> {
    let mut comp = vec![NONE; graph.count];
    let mut stack = Vec::new();
    for f in 0..graph.count {
        if comp[f] != NONE {
            continue;
        }
        comp[f] = f as i32;
        stack.push(f);
        while let Some(a) = stack.pop() {
            for k in graph.start[a]..graph.start[a + 1] {
                let b = graph.next[k];
                if comp[b] != NONE {
                    continue;
                }
                comp[b] = f as i32;
                stack.push(b);
            }
        }
    }
    comp
}

fn seeds(
    graph: &FaceGraph,
    component: &[i32],
    target: usize,
    work: &mut WorkBudget,
) -> Result<Vec<usize>, BevelError> {
    let mut distance = vec![f64::INFINITY; graph.count];
    let mut owner = vec![NONE; graph.count];
    let mut out: Vec<usize> = Vec::new();
    let farthest = |distance: &[f64], within: Option<i32>| -> Option<usize> {
        let mut best: Option<usize> = None;
        for f in 0..graph.count {
            if let Some(w) = within {
                if component[f] != w {
                    continue;
                }
            }
            if best.is_none_or(|b| distance[f] > distance[b]) {
                best = Some(f);
            }
        }
        best
    };
    loop {
        let Some(f) = farthest(&distance, None) else {
            break;
        };
        if distance[f] == 0.0 {
            break;
        }
        if out.len() >= target && distance[f].is_finite() {
            break;
        }
        grow(graph, &[f], &mut distance, &mut owner, work, out.len() as i32, None)?;
        out.push(f);
    }
    let mut per_comp: BTreeMap<i32, usize> = BTreeMap::new();
    let mut first_seed: BTreeMap<i32, usize> = BTreeMap::new();
    for &s in &out {
        let c = component[s];
        *per_comp.entry(c).or_insert(0) += 1;
        first_seed.entry(c).or_insert(s);
    }
    let mut closed: BTreeSet<i32> = per_comp.keys().copied().collect();
    for f in 0..graph.count {
        if graph.bounded[f] == 1 {
            closed.remove(&component[f]);
        }
    }
    let mut closed_sorted: Vec<i32> = closed.into_iter().collect();
    closed_sorted.sort_by_key(|c| first_seed[c]);
    for c in closed_sorted {
        if per_comp[&c] > 1 {
            continue;
        }
        if let Some(f) = farthest(&distance, Some(c)) {
            if distance[f] > 0.0 {
                out.push(f);
            }
        }
    }
    Ok(out)
}

fn disk_of(
    mesh: &EditMesh,
    faces: &[i32],
    member: &mut [u8],
    work: &mut WorkBudget,
) -> Result<Option<Island>, BevelError> {
    for &f in faces {
        member[f as usize] = 1;
    }
    let res = islands_of(
        mesh,
        |h| !is_hard(mesh, h) && member[mesh.h_face[(h ^ 1) as usize] as usize] == 1,
        work,
        Some(faces),
    );
    for &f in faces {
        member[f as usize] = 0;
    }
    let found = res?;
    if found.islands.len() != 1 {
        return Ok(None);
    }
    let island = found.islands.into_iter().next().unwrap();
    let mut halves = 0usize;
    for &f in &island.faces {
        halves += mesh.f_len[f as usize] as usize;
    }
    let edges = (halves + island.boundary.len()) / 2;
    let euler = (island.vertex_of.len() as i64) - (edges as i64) + (island.faces.len() as i64);
    Ok(if euler == 1 { Some(island) } else { None })
}

#[derive(Debug, Clone, Copy)]
struct Eval {
    valid: bool,
    mean: f64,
}

fn evaluate(
    mesh: &EditMesh,
    faces: &[i32],
    member: &mut [u8],
    max_distortion: f64,
    work: &mut WorkBudget,
) -> Result<Eval, BevelError> {
    let Some(island) = disk_of(mesh, faces, member, work)? else {
        return Ok(Eval {
            valid: false,
            mean: f64::INFINITY,
        });
    };
    let solved = match expmap(mesh, &island, work) {
        Ok(s) => s,
        Err(e) if e.code == "model-degenerate" => {
            return Ok(Eval {
                valid: false,
                mean: f64::INFINITY,
            })
        }
        Err(e) => return Err(e),
    };
    let uv: Vec<[f64; 2]> = (0..island.vertex_of.len())
        .map(|k| [solved.uv[2 * k], solved.uv[2 * k + 1]])
        .collect();
    let samples = samples_of(mesh, &island, &uv);
    let mut area3d = 0.0;
    let mut signed = 0.0;
    for s in &samples {
        area3d += s.area3d;
        signed += s.area_uv;
    }
    if !(area3d > 0.0) || signed == 0.0 {
        return Ok(Eval {
            valid: false,
            mean: f64::INFINITY,
        });
    }
    let orient = if signed > 0.0 { 1.0 } else { -1.0 };
    let area_uv = signed.abs();
    let mut sum = 0.0;
    let mut worst = 1.0f64;
    for s in &samples {
        let a = s.area_uv * orient;
        let d = if a > 0.0 && s.area3d > 0.0 {
            let rho = (a / area_uv) / (s.area3d / area3d);
            DISTORTION_CLIP.min(rho.max(1.0 / rho))
        } else {
            DISTORTION_CLIP
        };
        sum += d * s.area3d;
        worst = worst.max(d);
    }
    let mean = sum / area3d;
    Ok(Eval {
        valid: worst <= max_distortion * MAX_DISTORTION_FACTOR,
        mean,
    })
}

struct Patch {
    faces: Vec<i32>,
    normal_sum: Vec3,
    area: f64,
    mean: f64,
}

pub struct ChartJobParams {
    pub max_charts: usize,
    pub max_distortion: f64,
    pub max_normal_deviation: f64,
}

pub struct ChartMetricsItem {
    pub faces: usize,
    pub area3d: f64,
    pub mean_distortion: f64,
}

pub struct ChartJobOutput {
    pub cuts: Vec<u8>,
    pub face_chart: Vec<i32>,
    pub charts: Vec<ChartMetricsItem>,
    pub metrics_json: String,
    pub work_spent: f64,
}

fn fmt_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

pub fn run_chart_job_full(
    fxem_bytes: &[u8],
    params: &ChartJobParams,
    work: &mut WorkBudget,
) -> Result<ChartJobOutput, BevelError> {
    let mesh = decode_fxem(fxem_bytes)?;
    run_chart_mesh_full(&mesh, params, work)
}

/// Partition `mesh` into developable UV charts directly without FXEM round-trip.
pub fn run_chart_mesh_full(
    mesh: &EditMesh,
    params: &ChartJobParams,
    work: &mut WorkBudget,
) -> Result<ChartJobOutput, BevelError> {
    if params.max_charts < 1 || params.max_charts > 65536 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "maxCharts is an integer in [1, 65536]".to_string(),
            detail_json: format!("{{\"maxCharts\":{}}}", params.max_charts),
            hint: None,
        });
    }
    if !(params.max_distortion >= 1.0 && params.max_distortion <= DISTORTION_CLIP) {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "maxDistortion is in [1, 100]".to_string(),
            detail_json: format!("{{\"maxDistortion\":{}}}", fmt_f64(params.max_distortion)),
            hint: None,
        });
    }
    if !(params.max_normal_deviation > 0.0 && params.max_normal_deviation <= 180.0) {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "maxNormalDeviation is in (0, 180] degrees".to_string(),
            detail_json: format!(
                "{{\"maxNormalDeviation\":{}}}",
                fmt_f64(params.max_normal_deviation)
            ),
            hint: None,
        });
    }
    if mesh.face_count() == 0 {
        return Err(BevelError {
            code: "model-precondition",
            message: "uv.chart has faces to chart".to_string(),
            detail_json: "{}".to_string(),
            hint: None,
        });
    }
    let graph = build_face_graph(&mesh);
    work.spend((graph.next.len() + graph.count) as f64)?;
    let component = graph_components(&graph);
    let mut seeded = seeds(&graph, &component, params.max_charts.min(graph.count), work)?;
    let mut label = vec![NONE; graph.count];
    let mut member = vec![0u8; graph.count];

    for round in 0..=DISK_ROUNDS {
        let mut distance = vec![f64::INFINITY; graph.count];
        label.fill(NONE);
        grow(&graph, &seeded, &mut distance, &mut label, work, 0, None)?;
        if round == DISK_ROUNDS {
            break;
        }
        let mut grown: Vec<Vec<i32>> = vec![Vec::new(); seeded.len()];
        for f in 0..graph.count {
            if label[f] != NONE {
                grown[label[f] as usize].push(f as i32);
            }
        }
        let mut extra = Vec::new();
        for faces in &grown {
            if disk_of(&mesh, faces, &mut member, work)?.is_some() {
                continue;
            }
            let mut far: Option<usize> = None;
            for &f in faces {
                let fu = f as usize;
                if far.is_none_or(|b| distance[fu] > distance[b]) {
                    far = Some(fu);
                }
            }
            if let Some(fu) = far {
                if distance[fu] > 0.0 {
                    extra.push(fu);
                }
            }
        }
        if extra.is_empty() {
            break;
        }
        seeded.extend(extra);
    }

    let mut patches: BTreeMap<usize, Patch> = BTreeMap::new();
    let mut face_region = vec![NONE; graph.count];
    let add_patch = |patches: &mut BTreeMap<usize, Patch>,
                     face_region: &mut [i32],
                     id: usize,
                     faces: Vec<i32>,
                     mean: f64| {
        let mut normal_sum = [0.0; 3];
        let mut area = 0.0;
        for &f in &faces {
            let fu = f as usize;
            let n = graph.normal[fu];
            let a = graph.area[fu];
            normal_sum[0] += n[0] * a;
            normal_sum[1] += n[1] * a;
            normal_sum[2] += n[2] * a;
            area += a;
            face_region[fu] = id as i32;
        }
        patches.insert(
            id,
            Patch {
                faces,
                normal_sum,
                area,
                mean,
            },
        );
    };

    let mut initial: Vec<Vec<i32>> = vec![Vec::new(); seeded.len()];
    for f in 0..graph.count {
        initial[label[f] as usize].push(f as i32);
    }
    let mut within = vec![NONE; graph.count];
    let mut scratch = vec![f64::INFINITY; graph.count];
    let mut half_lbl = vec![NONE; graph.count];
    let mut region = 0i32;

    let halves = |faces: &[i32],
                  from: [usize; 2],
                  within: &mut [i32],
                  scratch: &mut [f64],
                  half_lbl: &mut [i32],
                  region: &mut i32,
                  work: &mut WorkBudget|
     -> Result<[Vec<i32>; 2], BevelError> {
        *region += 1;
        let reg = *region;
        for &f in faces {
            within[f as usize] = reg;
            scratch[f as usize] = f64::INFINITY;
        }
        grow(
            &graph,
            &from,
            scratch,
            half_lbl,
            work,
            0,
            Some((within, reg)),
        )?;
        let mut parts = [Vec::new(), Vec::new()];
        for &f in faces {
            let h = half_lbl[f as usize];
            if h == 0 || h == 1 {
                parts[h as usize].push(f);
            }
        }
        Ok(parts)
    };

    let farthest_in = |faces: &[i32],
                       from: usize,
                       within: &mut [i32],
                       scratch: &mut [f64],
                       half_lbl: &mut [i32],
                       region: &mut i32,
                       work: &mut WorkBudget|
     -> Result<usize, BevelError> {
        *region += 1;
        let reg = *region;
        for &f in faces {
            within[f as usize] = reg;
            scratch[f as usize] = f64::INFINITY;
        }
        grow(
            &graph,
            &[from],
            scratch,
            half_lbl,
            work,
            0,
            Some((within, reg)),
        )?;
        let mut best: Option<usize> = None;
        for &f in faces {
            let fu = f as usize;
            if fu != from && best.is_none_or(|b| scratch[fu] > scratch[b]) {
                best = Some(fu);
            }
        }
        Ok(best.unwrap_or(from))
    };

    let mut evaluations = 0usize;
    let mut splits = 0usize;
    let mut next_id = 0usize;

    let settle = |start: Vec<Vec<i32>>,
                  patches: &mut BTreeMap<usize, Patch>,
                  face_region: &mut [i32],
                  member: &mut [u8],
                  within: &mut [i32],
                  scratch: &mut [f64],
                  half_lbl: &mut [i32],
                  region: &mut i32,
                  evaluations: &mut usize,
                  splits: &mut usize,
                  next_id: &mut usize,
                  work: &mut WorkBudget|
     -> Result<(), BevelError> {
        let mut queue = start;
        let mut q = 0usize;
        while q < queue.len() {
            let faces = queue[q].clone();
            q += 1;
            let e = evaluate(&mesh, &faces, member, params.max_distortion, work)?;
            *evaluations += 1;
            if (e.valid && e.mean <= params.max_distortion) || faces.len() == 1 {
                add_patch(patches, face_region, *next_id, faces, e.mean);
                *next_id += 1;
                continue;
            }
            let b = farthest_in(
                &faces,
                faces[0] as usize,
                within,
                scratch,
                half_lbl,
                region,
                work,
            )?;
            let c = farthest_in(&faces, b, within, scratch, half_lbl, region, work)?;
            let [p0, p1] = halves(&faces, [b, c], within, scratch, half_lbl, region, work)?;
            queue.push(p0);
            queue.push(p1);
            *splits += 1;
        }
        Ok(())
    };

    settle(
        initial,
        &mut patches,
        &mut face_region,
        &mut member,
        &mut within,
        &mut scratch,
        &mut half_lbl,
        &mut region,
        &mut evaluations,
        &mut splits,
        &mut next_id,
        work,
    )?;

    let mut merges = 0usize;
    let mut cache: HashMap<(usize, usize), Eval> = HashMap::new();
    for fraction in STAGES {
        let limit = cos(((params.max_normal_deviation * fraction) / 180.0) * std::f64::consts::PI);
        loop {
            let mut candidates: Vec<(usize, usize, Eval, f64)> = Vec::new();
            let patch_ids: Vec<usize> = patches.keys().copied().collect();
            for &a in &patch_ids {
                let patch = &patches[&a];
                let mut near: BTreeSet<usize> = BTreeSet::new();
                for &f in &patch.faces {
                    let fu = f as usize;
                    for k in graph.start[fu]..graph.start[fu + 1] {
                        let b = face_region[graph.next[k]] as usize;
                        if b > a {
                            near.insert(b);
                        }
                    }
                }
                for b in near {
                    let other = &patches[&b];
                    let turn = dot(normalize(patch.normal_sum), normalize(other.normal_sum));
                    if turn < limit {
                        continue;
                    }
                    let e = if let Some(&cached) = cache.get(&(a, b)) {
                        cached
                    } else {
                        let mut merged_faces =
                            Vec::with_capacity(patch.faces.len() + other.faces.len());
                        merged_faces.extend_from_slice(&patch.faces);
                        merged_faces.extend_from_slice(&other.faces);
                        merged_faces.sort_unstable();
                        let r = evaluate(
                            &mesh,
                            &merged_faces,
                            &mut member,
                            params.max_distortion,
                            work,
                        )?;
                        evaluations += 1;
                        cache.insert((a, b), r);
                        r
                    };
                    if !e.valid || e.mean > params.max_distortion {
                        continue;
                    }
                    let score = 10.0 * (1.0 - turn)
                        + (e.mean - patch.mean).abs().max((e.mean - other.mean).abs());
                    candidates.push((a, b, e, score));
                }
            }
            candidates.sort_by(|x, y| {
                x.3.total_cmp(&y.3)
                    .then_with(|| x.0.cmp(&y.0))
                    .then_with(|| x.1.cmp(&y.1))
            });
            let mut used: BTreeSet<usize> = BTreeSet::new();
            let mut merged = 0usize;
            for (a, b, e, _) in candidates {
                if used.contains(&a) || used.contains(&b) {
                    continue;
                }
                used.insert(a);
                used.insert(b);
                let pa = patches.remove(&a).unwrap();
                let pb = patches.remove(&b).unwrap();
                let mut faces = Vec::with_capacity(pa.faces.len() + pb.faces.len());
                faces.extend_from_slice(&pa.faces);
                faces.extend_from_slice(&pb.faces);
                faces.sort_unstable();
                add_patch(&mut patches, &mut face_region, next_id, faces, e.mean);
                next_id += 1;
                merged += 1;
            }
            merges += merged;
            if merged == 0 {
                break;
            }
        }
    }

    let mut slit_splits = 0usize;
    for e in mesh.edges() {
        let f = mesh.h_face[(e * 2) as usize];
        let g = mesh.h_face[(e * 2 + 1) as usize];
        if f == NONE || g == NONE || !is_hard(&mesh, e * 2) {
            continue;
        }
        let id = face_region[f as usize];
        if id != face_region[g as usize] {
            continue;
        }
        let id_u = id as usize;
        let p_faces = patches[&id_u].faces.clone();
        let [p0, p1] = halves(
            &p_faces,
            [f as usize, g as usize],
            &mut within,
            &mut scratch,
            &mut half_lbl,
            &mut region,
            work,
        )?;
        patches.remove(&id_u);
        settle(
            vec![p0, p1],
            &mut patches,
            &mut face_region,
            &mut member,
            &mut within,
            &mut scratch,
            &mut half_lbl,
            &mut region,
            &mut evaluations,
            &mut splits,
            &mut next_id,
            work,
        )?;
        slit_splits += 1;
    }

    let mut order: Vec<Patch> = patches.into_values().collect();
    order.sort_by_key(|p| p.faces[0]);
    let mut face_chart = vec![NONE; graph.count];
    let mut charts = Vec::with_capacity(order.len());
    for (idx, patch) in order.into_iter().enumerate() {
        for &f in &patch.faces {
            face_chart[f as usize] = idx as i32;
        }
        charts.push(ChartMetricsItem {
            faces: patch.faces.len(),
            area3d: patch.area,
            mean_distortion: patch.mean,
        });
    }
    let mut cuts = vec![0u8; (mesh.half_high_water as usize) >> 1];
    let mut cut_count = 0usize;
    let mut hard_count = 0usize;
    for e in mesh.edges() {
        let h = e * 2;
        if is_hard(&mesh, h) {
            if mesh.h_face[(h ^ 1) as usize] != NONE && mesh.h_face[h as usize] != NONE {
                hard_count += 1;
            }
            continue;
        }
        if face_chart[mesh.h_face[h as usize] as usize]
            != face_chart[mesh.h_face[(h ^ 1) as usize] as usize]
        {
            cuts[e as usize] = 1;
            cut_count += 1;
        }
    }
    let mut worst = 1.0f64;
    for c in &charts {
        worst = worst.max(c.mean_distortion);
    }
    let comp_count: BTreeSet<i32> = component.into_iter().collect();
    let metrics_json = format!(
        "{{\"faces\":{},\"initialPatches\":{},\"charts\":{},\"components\":{},\"splits\":{},\"merges\":{},\"evaluations\":{},\"slitSplits\":{},\"cuts\":{},\"hardEdges\":{},\"meanDistortion\":{}}}",
        graph.count,
        seeded.len(),
        charts.len(),
        comp_count.len(),
        splits,
        merges,
        evaluations,
        slit_splits,
        cut_count,
        hard_count,
        fmt_f64(worst)
    );

    Ok(ChartJobOutput {
        cuts,
        face_chart,
        charts,
        metrics_json,
        work_spent: work.units,
    })
}
