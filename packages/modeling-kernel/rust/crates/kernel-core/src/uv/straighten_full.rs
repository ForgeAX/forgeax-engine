//! Full-contract UV boundary straightening (`uv.straighten`) matching `packages/modeling/src/compute/uv-straighten.ts`.

use std::collections::{BTreeSet, HashMap};

use crate::dmath::atan2;
use crate::mesh::geom::{length, sub, Vec3};
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP};
use crate::ops::bevel_full::BevelError;
use crate::uv::fxem::{decode_fxem, encode_corner_uvs};
use crate::uv::slim_full::{
    flip_free_step, overlap_pairs, rest_of, slim, slim_energy, SlimIsland,
};
use crate::uv::sparse_full::WorkBudget;
use crate::uv::unwrap_full::{channel_islands_faces, metrics_of, samples_of, Island, Uv};

const DEGREES: f64 = 180.0 / std::f64::consts::PI;
const MAX_STAGES: usize = 16;
const MOVE_MARGIN: f64 = 0.5;
const MIN_MOVE: f64 = 1e-3;
const RELAX_PARTIAL: usize = 6;
const RELAX_FINAL: usize = 24;

struct Chain {
    elements: Vec<usize>,
    selected: bool,
}

fn boundary_runs(mesh: &EditMesh, island: &Island) -> Vec<Vec<i32>> {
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
            lp.push(h);
            let next_el = island.element[&mesh.h_next[h as usize]];
            cur = out.get(&next_el).copied();
        }
        loops.push(lp);
    }
    loops
}

fn turn_degrees(a: Uv, b: Uv, c: Uv) -> f64 {
    let x0 = b[0] - a[0];
    let y0 = b[1] - a[1];
    let x1 = c[0] - b[0];
    let y1 = c[1] - b[1];
    atan2(x0 * y1 - y0 * x1, x0 * x1 + y0 * y1).abs() * DEGREES
}

fn chord_deviation(points: &[Uv]) -> f64 {
    let first = points[0];
    let last = points[points.len() - 1];
    let cx = last[0] - first[0];
    let cy = last[1] - first[1];
    let mut worst = 0.0f64;
    for i in 0..points.len().saturating_sub(1) {
        let a = points[i];
        let b = points[i + 1];
        let ex = b[0] - a[0];
        let ey = b[1] - a[1];
        if ex == 0.0 && ey == 0.0 {
            continue;
        }
        worst = worst.max(atan2(cx * ey - cy * ex, cx * ex + cy * ey).abs() * DEGREES);
    }
    worst
}

fn chains_of(mesh: &EditMesh, island: &Island, uv: &[Uv], max_angle: f64) -> (Vec<Chain>, usize) {
    let mut chains = Vec::new();
    let mut candidates = 0usize;
    for run in boundary_runs(mesh, island) {
        let elements: Vec<usize> = run.iter().map(|&h| island.element[&h]).collect();
        let m = elements.len();
        let mut corners = Vec::new();
        for i in 0..m {
            let a = uv[elements[(i + m - 1) % m]];
            let b = uv[elements[i]];
            let c = uv[elements[(i + 1) % m]];
            let is_corner = (a[0] == b[0] && a[1] == b[1])
                || (b[0] == c[0] && b[1] == c[1])
                || turn_degrees(a, b, c) > max_angle;
            if is_corner {
                corners.push(i);
            }
        }
        for (j, &from) in corners.iter().enumerate() {
            let to = corners[(j + 1) % corners.len()];
            let count = (to + m - from) % m;
            if count < 2 {
                continue;
            }
            candidates += 1;
            let picked: Vec<usize> = (0..=count).map(|i| (from + i) % m).collect();
            let points: Vec<Uv> = picked.iter().map(|&i| uv[elements[i]]).collect();
            let first = points[0];
            let last = points[count];
            if first[0] == last[0] && first[1] == last[1] {
                continue;
            }
            if chord_deviation(&points) > max_angle {
                continue;
            }
            let selected = picked[..count]
                .iter()
                .any(|&i| (mesh.e_flags[(run[i] >> 1) as usize] & EDGE_SEAM) != 0);
            chains.push(Chain {
                elements: picked.into_iter().map(|i| elements[i]).collect(),
                selected,
            });
        }
    }
    (chains, candidates)
}

fn achieved_angle(chains: &[Chain], uv: &[Uv]) -> f64 {
    let mut worst = 0.0f64;
    for chain in chains {
        let pts: Vec<Uv> = chain.elements.iter().map(|&e| uv[e]).collect();
        worst = worst.max(chord_deviation(&pts));
    }
    worst
}

fn frozen_elements(mesh: &EditMesh, island: &Island) -> BTreeSet<usize> {
    let mut out = BTreeSet::new();
    for &h in &island.boundary {
        if (mesh.e_flags[(h >> 1) as usize] & EDGE_SHARP) == 0 {
            continue;
        }
        out.insert(island.element[&h]);
        out.insert(island.element[&mesh.h_next[h as usize]]);
    }
    out
}

pub fn rejection(
    mesh: &EditMesh,
    island: &Island,
    before: &[Uv],
    candidate: &[Uv],
    max_stretch: f64,
) -> Option<&'static str> {
    let was = metrics_of(&samples_of(mesh, island, before));
    let after = metrics_of(&samples_of(mesh, island, candidate));
    if after.flipped + after.zero_area > 0 {
        return Some("flipped");
    }
    if !(after.stretch_linf <= was.stretch_linf * max_stretch) {
        return Some("stretch");
    }
    let flat = |pts: &[Uv]| -> Vec<f64> {
        let mut out = Vec::with_capacity(pts.len() * 2);
        for &p in pts {
            out.push(p[0]);
            out.push(p[1]);
        }
        out
    };
    if overlap_pairs(&island.triangles, &flat(candidate))
        > overlap_pairs(&island.triangles, &flat(before))
    {
        return Some("overlap");
    }
    None
}

pub struct StraightenIslandReport {
    pub faces: usize,
    pub chains: usize,
    pub straightened: usize,
    pub status: &'static str,
    pub angle_before: f64,
    pub max_angle_error: f64,
    pub stretch_before: f64,
    pub stretch_after: f64,
}

fn straighten_island(
    mesh: &EditMesh,
    island: &Island,
    uv: &[Uv],
    max_angle: f64,
    max_stretch: f64,
    selected_only: bool,
    work: &mut WorkBudget,
) -> Result<(Vec<Uv>, StraightenIslandReport), BevelError> {
    let tris = &island.triangles;
    let mut signed = 0.0;
    for t in (0..tris.len()).step_by(3) {
        let a = uv[tris[t]];
        let b = uv[tris[t + 1]];
        let c = uv[tris[t + 2]];
        signed += ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) * 0.5;
    }
    let mirror = if signed < 0.0 { -1.0 } else { 1.0 };
    let framed = |pts: &[Uv]| -> Vec<Uv> {
        if mirror < 0.0 {
            pts.iter().map(|&p| [p[0], -p[1]]).collect()
        } else {
            pts.to_vec()
        }
    };
    let before_framed = framed(uv);
    let before = metrics_of(&samples_of(mesh, island, &before_framed));
    let (all_chains, candidates) = chains_of(mesh, island, uv, max_angle);
    let frozen = frozen_elements(mesh, island);
    let chains: Vec<Chain> = all_chains
        .into_iter()
        .filter(|c| {
            (!selected_only || c.selected)
                && !c.elements[1..c.elements.len() - 1]
                    .iter()
                    .any(|e| frozen.contains(e))
        })
        .collect();
    let kept = |status: &'static str, straightened: usize, angle_before: f64| {
        (
            uv.to_vec(),
            StraightenIslandReport {
                faces: island.faces.len(),
                chains: candidates,
                straightened,
                status,
                angle_before,
                max_angle_error: 0.0,
                stretch_before: before.stretch_linf,
                stretch_after: before.stretch_linf,
            },
        )
    };
    if chains.is_empty() {
        return Ok(kept("none", 0, 0.0));
    }
    let mut angle_before = 0.0f64;
    for c in &chains {
        let pts: Vec<Uv> = c.elements.iter().map(|&e| uv[e]).collect();
        angle_before = angle_before.max(chord_deviation(&pts));
    }

    let n = island.vertex_of.len();
    let points: Vec<Vec3> = island.vertex_of.iter().map(|&v| mesh.position(v)).collect();
    let shape = SlimIsland {
        points: &points,
        triangles: tris,
        disk: None,
    };
    let Some(rest) = rest_of(&shape) else {
        return Ok(kept("unavailable", 0, angle_before));
    };
    let area3d: f64 = rest.area.iter().sum();
    if !(signed.abs() > 0.0) {
        return Ok(kept("flipped", 0, angle_before));
    }
    let scale = (area3d / signed.abs()).sqrt();
    let mut x = vec![0.0; 2 * n];
    for (k, &p) in uv.iter().enumerate() {
        x[2 * k] = p[0] * scale;
        x[2 * k + 1] = mirror * p[1] * scale;
    }
    if slim_energy(&shape, &x).is_infinite() {
        return Ok(kept("flipped", 0, angle_before));
    }

    let mut target = x.clone();
    let mut fixed = vec![0u8; n];
    for &e in &frozen {
        fixed[e] = 1;
    }
    let mut moved: BTreeSet<usize> = BTreeSet::new();
    for chain in &chains {
        let first = chain.elements[0];
        let last = chain.elements[chain.elements.len() - 1];
        let a = [x[2 * first], x[2 * first + 1]];
        let b = [x[2 * last], x[2 * last + 1]];
        let mut steps = Vec::with_capacity(chain.elements.len() - 1);
        let mut total = 0.0;
        for i in 0..chain.elements.len() - 1 {
            let d = length(sub(
                points[chain.elements[i + 1]],
                points[chain.elements[i]],
            ));
            steps.push(d);
            total += d;
        }
        let mut run = 0.0;
        for (i, &e) in chain.elements.iter().enumerate() {
            fixed[e] = 1;
            if i > 0 && i + 1 < chain.elements.len() {
                let s = if total > 0.0 {
                    run / total
                } else {
                    (i as f64) / ((chain.elements.len() - 1) as f64)
                };
                target[2 * e] = a[0] + s * (b[0] - a[0]);
                target[2 * e + 1] = a[1] + s * (b[1] - a[1]);
                moved.insert(e);
            }
            if i < steps.len() {
                run += steps[i];
            }
        }
    }

    let mut done = false;
    for _stage in 0..MAX_STAGES {
        if done {
            break;
        }
        work.spend((tris.len() * 16) as f64)?;
        let mut dir = vec![0.0; 2 * n];
        for &e in &moved {
            dir[2 * e] = target[2 * e] - x[2 * e];
            dir[2 * e + 1] = target[2 * e + 1] - x[2 * e + 1];
        }
        let reach = flip_free_step(&rest, tris, &x, &dir);
        let s = if reach > 1.0 { 1.0 } else { MOVE_MARGIN * reach };
        if !(s >= MIN_MOVE) {
            break;
        }
        for &e in &moved {
            x[2 * e] += s * dir[2 * e];
            x[2 * e + 1] += s * dir[2 * e + 1];
        }
        if s == 1.0 {
            for &e in &moved {
                x[2 * e] = target[2 * e];
                x[2 * e + 1] = target[2 * e + 1];
            }
        }
        let iters = if s == 1.0 { RELAX_FINAL } else { RELAX_PARTIAL };
        if let Some(relaxed) = slim(&shape, &x, work, Some(&fixed), Some(iters))? {
            x.copy_from_slice(&relaxed.uv);
        }
        done = s == 1.0;
    }
    if !done {
        return Ok(kept("blocked", 0, angle_before));
    }

    // Match JS Math.fround before rejection checks!
    let candidate: Vec<Uv> = (0..n)
        .map(|k| {
            [
                ((x[2 * k] / scale) as f32) as f64,
                (((mirror * x[2 * k + 1]) / scale) as f32) as f64,
            ]
        })
        .collect();
    let cand_framed = framed(&candidate);
    if let Some(verdict) = rejection(mesh, island, &before_framed, &cand_framed, max_stretch) {
        return Ok(kept(verdict, 0, angle_before));
    }
    let after = metrics_of(&samples_of(mesh, island, &cand_framed));
    let straightened = chains.len();
    let status = if straightened == candidates {
        "accepted"
    } else {
        "partial"
    };
    Ok((
        candidate.clone(),
        StraightenIslandReport {
            faces: island.faces.len(),
            chains: candidates,
            straightened,
            status,
            angle_before,
            max_angle_error: achieved_angle(&chains, &candidate),
            stretch_before: before.stretch_linf,
            stretch_after: after.stretch_linf,
        },
    ))
}

pub struct StraightenJobOutput {
    pub corner_uvs: Vec<u8>,
    pub face_island: Vec<i32>,
    pub islands: Vec<StraightenIslandReport>,
    pub metrics_json: String,
    pub work_spent: f64,
}

pub struct StraightenMeshOutput {
    pub face_island: Vec<i32>,
    pub islands: Vec<StraightenIslandReport>,
    pub metrics_json: String,
    pub work_spent: f64,
}

struct StraightenCoreOutput {
    islands_topo: Vec<Island>,
    placed: Vec<Vec<Uv>>,
    face_island: Vec<i32>,
    reports: Vec<StraightenIslandReport>,
    metrics_json: String,
    work_spent: f64,
}

fn fmt_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn straighten_mesh_core(
    mesh: &EditMesh,
    faces: Option<&[i32]>,
    channel: CornerChannelKind,
    max_angle: f64,
    max_stretch: f64,
    selected: bool,
    work: &mut WorkBudget,
) -> Result<StraightenCoreOutput, BevelError> {
    if !(max_angle.is_finite() && max_angle > 0.0 && max_angle < 90.0) {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "maxAngle is a number of degrees in (0, 90)".to_string(),
            detail_json: format!("{{\"maxAngle\":{}}}", fmt_f64(max_angle)),
            hint: None,
        });
    }
    if !(max_stretch.is_finite() && max_stretch >= 1.0) {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "maxStretch is a finite number of at least 1".to_string(),
            detail_json: format!("{{\"maxStretch\":{}}}", fmt_f64(max_stretch)),
            hint: None,
        });
    }
    let found = channel_islands_faces(mesh, channel, faces, work)?;
    let islands = found.islands;
    let face_island = found.face_island;
    let mut placed: Vec<Vec<Uv>> = Vec::with_capacity(islands.len());
    let mut reports: Vec<StraightenIslandReport> = Vec::with_capacity(islands.len());
    for island in &islands {
        let mut uv = vec![[0.0, 0.0]; island.vertex_of.len()];
        for (&h, &k) in &island.element {
            let v = mesh.corner(channel, h).unwrap();
            uv[k] = [v[0] as f64, v[1] as f64];
        }
        let (out_uv, info) =
            straighten_island(mesh, island, &uv, max_angle, max_stretch, selected, work)?;
        placed.push(out_uv);
        reports.push(info);
    }
    let count = |st: &str| reports.iter().filter(|r| r.status == st).count();
    let total_chains: usize = reports.iter().map(|r| r.chains).sum();
    let total_straightened: usize = reports.iter().map(|r| r.straightened).sum();
    let max_angle_error = reports
        .iter()
        .filter(|r| r.straightened > 0)
        .fold(0.0f64, |m, r| m.max(r.max_angle_error));
    let angle_before = reports
        .iter()
        .filter(|r| r.straightened > 0)
        .fold(0.0f64, |m, r| m.max(r.angle_before));
    let metrics_json = format!(
        "{{\"islands\":{},\"chains\":{},\"straightened\":{},\"accepted\":{},\"partial\":{},\"none\":{},\"flipped\":{},\"blocked\":{},\"stretchRejected\":{},\"overlapRejected\":{},\"unavailable\":{},\"maxAngleError\":{},\"angleBefore\":{}}}",
        islands.len(),
        total_chains,
        total_straightened,
        count("accepted"),
        count("partial"),
        count("none"),
        count("flipped"),
        count("blocked"),
        count("stretch"),
        count("overlap"),
        count("unavailable"),
        fmt_f64(max_angle_error),
        fmt_f64(angle_before),
    );
    Ok(StraightenCoreOutput {
        islands_topo: islands,
        placed,
        face_island,
        reports,
        metrics_json,
        work_spent: work.units,
    })
}

/// Straighten UV island boundary chains directly in-place on `mesh` for `channel` (zero FXEM round-trip).
pub fn run_straighten_mesh_full(
    mesh: &mut EditMesh,
    faces: Option<&[i32]>,
    channel: CornerChannelKind,
    max_angle: f64,
    max_stretch: f64,
    selected: bool,
    work: &mut WorkBudget,
) -> Result<StraightenMeshOutput, BevelError> {
    let out = straighten_mesh_core(mesh, faces, channel, max_angle, max_stretch, selected, work)?;
    for (idx, island) in out.islands_topo.iter().enumerate() {
        let uv = &out.placed[idx];
        for (&h, &k) in &island.element {
            mesh.set_corner(channel, h, &[uv[k][0] as f32, uv[k][1] as f32]);
        }
    }
    Ok(StraightenMeshOutput {
        face_island: out.face_island,
        islands: out.reports,
        metrics_json: out.metrics_json,
        work_spent: out.work_spent,
    })
}

pub fn run_straighten_job_full(
    fxem_bytes: &[u8],
    max_angle: f64,
    max_stretch: f64,
    selected: bool,
    work: &mut WorkBudget,
) -> Result<StraightenJobOutput, BevelError> {
    let mesh = decode_fxem(fxem_bytes)?;
    let out = straighten_mesh_core(
        &mesh,
        None,
        CornerChannelKind::Uv0,
        max_angle,
        max_stretch,
        selected,
        work,
    )?;
    let corner_uvs = encode_corner_uvs(&mesh, |h| {
        let i = out.face_island[mesh.h_face[h as usize] as usize] as usize;
        out.placed[i][out.islands_topo[i].element[&h]]
    });
    Ok(StraightenJobOutput {
        corner_uvs,
        face_island: out.face_island,
        islands: out.reports,
        metrics_json: out.metrics_json,
        work_spent: out.work_spent,
    })
}
