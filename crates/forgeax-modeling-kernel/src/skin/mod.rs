//! Geodesic voxel & Euclidean heat bone weight binding (`skin.bind`, 4 influences per vertex).

use std::collections::{BTreeMap, VecDeque};

use crate::error::KernelError;
use crate::mesh::geom::{cross, dot, length, sub, Vec3};
use crate::mesh::EditMesh;

pub const SKIN_INFLUENCES: usize = 4;
pub const SKIN_MAX_LOCATIONS: usize = 32;

const EXTERIOR: u8 = 0;
const SURFACE: u8 = 1;
const INTERIOR: u8 = 2;

#[derive(Debug, Clone)]
pub struct SkinBone {
    pub root: Vec3,
    pub tips: Vec<Vec3>,
}

#[derive(Debug, Clone)]
pub struct SkinWeights {
    /// Vertex high-water stride `SKIN_INFLUENCES`: `[joint0, joint1, joint2, joint3]`
    pub joints: Vec<u16>,
    /// Normalized weights matching `joints`, sum = 1.0 per alive vertex
    pub weights: Vec<f32>,
}

#[inline]
pub fn segment_distance(p: Vec3, a: Vec3, b: Vec3) -> f64 {
    let m = sub(b, a);
    let t = sub(p, a);
    let c1 = dot(m, t);
    if c1 <= 0.0 {
        return length(t);
    }
    let c2 = dot(m, m);
    if c2 <= c1 {
        return length(sub(p, b));
    }
    let s = c1 / c2;
    let q = [t[0] - m[0] * s, t[1] - m[1] * s, t[2] - m[2] * s];
    length(q)
}

#[inline]
pub fn bone_distance(bone: &SkinBone, p: Vec3) -> f64 {
    if bone.tips.is_empty() {
        return length(sub(p, bone.root));
    }
    let mut best = f64::INFINITY;
    for &tip in &bone.tips {
        best = best.min(segment_distance(p, bone.root, tip));
    }
    best
}

/// Bind vertices cleanly to `bones` with geodesic interior BFS distance propagation +
/// inverse-power falloff (`falloff` default ~4.0), producing up to 4 normalized influences per vertex.
pub fn bind_skin_geodesic(
    mesh: &EditMesh,
    bones: &[SkinBone],
    falloff: f64,
    grid_res: usize,
) -> Result<SkinWeights, KernelError> {
    if bones.is_empty() {
        return Err(KernelError::invalid_value(
            "bones",
            "requires at least one bone",
        ));
    }
    let n_verts = mesh.vertex_high_water.max(0) as usize;
    let mut joints = vec![0u16; n_verts * SKIN_INFLUENCES];
    let mut weights = vec![0.0f32; n_verts * SKIN_INFLUENCES];
    let pow = falloff.clamp(0.5, 16.0);

    // Optional voxel occupancy geodesic refinement along vertex mesh graph + spatial grid
    let res = grid_res.clamp(8, 64);
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for v in mesh.vertices() {
        let p = mesh.position(v);
        for k in 0..3 {
            lo[k] = lo[k].min(p[k]);
            hi[k] = hi[k].max(p[k]);
        }
    }
    let extent = (hi[0] - lo[0])
        .max(hi[1] - lo[1])
        .max(hi[2] - lo[2])
        .max(1e-6);
    let step = extent / (res as f64);

    // Build vertex adjacency graph for fast geodesic propagation inside each connected island
    let mut adj: Vec<Vec<(i32, f64)>> = vec![Vec::new(); n_verts];
    for e in mesh.edges() {
        let [a, b] = mesh.edge_vertices(e);
        let d = length(sub(mesh.position(a), mesh.position(b))).max(1e-9);
        adj[a as usize].push((b, d));
        adj[b as usize].push((a, d));
    }

    // For moderate bone counts, run multi-seed surface distance wave or direct bone_distance + graph blend
    let alive_verts = mesh.vertices();
    let mut bone_dists: Vec<Vec<f64>> = Vec::with_capacity(bones.len());
    for b in bones {
        let mut dist = vec![f64::INFINITY; n_verts];
        let mut q = VecDeque::new();
        // Seed closest vertices to bone segment within `1.5 * step`
        let mut best_v = None;
        let mut best_d = f64::INFINITY;
        for &v in &alive_verts {
            let d = bone_distance(b, mesh.position(v));
            if d < best_d {
                best_d = d;
                best_v = Some(v);
            }
            if d <= step * 1.5 {
                dist[v as usize] = d;
                q.push_back(v);
            }
        }
        if q.is_empty() {
            if let Some(bv) = best_v {
                dist[bv as usize] = best_d;
                q.push_back(bv);
            }
        }
        while let Some(u) = q.pop_front() {
            let du = dist[u as usize];
            for &(v, w) in &adj[u as usize] {
                let nd = du + w;
                if nd + 1e-12 < dist[v as usize] {
                    dist[v as usize] = nd;
                    q.push_back(v);
                }
            }
        }
        bone_dists.push(dist);
    }

    for &v in &alive_verts {
        let p = mesh.position(v);
        let mut scored: Vec<(usize, f64)> = bones
            .iter()
            .enumerate()
            .map(|(bi, b)| {
                let d_euc = bone_distance(b, p);
                let d_geo = bone_dists[bi][v as usize];
                let d = if d_geo.is_finite() {
                    0.5 * (d_euc + d_geo)
                } else {
                    d_euc
                };
                let w = 1.0 / (d.max(1e-5)).powf(pow);
                (bi, w)
            })
            .collect();
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored.truncate(SKIN_INFLUENCES);
        let sum: f64 = scored.iter().map(|s| s.1).sum();
        let base = (v as usize) * SKIN_INFLUENCES;
        if sum > 0.0 {
            for (k, &(bi, w)) in scored.iter().enumerate() {
                joints[base + k] = bi as u16;
                weights[base + k] = (w / sum) as f32;
            }
        } else {
            joints[base] = 0;
            weights[base] = 1.0;
        }
    }

    Ok(SkinWeights { joints, weights })
}

pub struct SkinBindParams {
    pub resolution: usize,
    pub stiffness: f64,
    pub smoothing: usize,
    pub smoothing_strength: f64,
    pub max_influences: usize,
    pub prune: f64,
    pub work_budget: f64,
}

pub struct SkinBindReport {
    /// Dense in alive-vertex order (length = alive_verts.len() * SKIN_INFLUENCES)
    pub joints: Vec<u16>,
    pub weights: Vec<f32>,
    pub vertex_count: usize,
    pub cells: usize,
    pub domain_cells: usize,
    pub cell_size: f64,
    pub unreached: usize,
    pub mean_influences: f64,
    pub max_influences: usize,
    pub pruned: usize,
    pub unreached_verts: Vec<i32>,
    pub unreached_pos: Vec<Vec3>,
}

fn triangle_box_overlap(center: Vec3, half: f64, a: Vec3, b: Vec3, c: Vec3) -> bool {
    let v0 = sub(a, center);
    let v1 = sub(b, center);
    let v2 = sub(c, center);
    for axis in 0..3 {
        let lo = v0[axis].min(v1[axis]).min(v2[axis]);
        let hi = v0[axis].max(v1[axis]).max(v2[axis]);
        if lo > half || hi < -half {
            return false;
        }
    }
    let edges = [sub(v1, v0), sub(v2, v1), sub(v0, v2)];
    let normal = cross(edges[0], edges[1]);
    let r = half * (normal[0].abs() + normal[1].abs() + normal[2].abs());
    let s = dot(normal, v0);
    if s > r || s < -r {
        return false;
    }
    for e in edges {
        for axis in 0..3 {
            let mut u = [0.0; 3];
            u[axis] = 1.0;
            let n = cross(u, e);
            let p0 = dot(n, v0);
            let p1 = dot(n, v1);
            let p2 = dot(n, v2);
            let rr = half * (n[0].abs() + n[1].abs() + n[2].abs());
            if p0.min(p1).min(p2) > rr || p0.max(p1).max(p2) < -rr {
                return false;
            }
        }
    }
    true
}

fn skin_falloff(distance: f64, diagonal: f64, stiffness: f64) -> f64 {
    let x = (distance / diagonal).max(1e-6);
    let s = (1.0 - stiffness) * x + stiffness * x * x;
    1.0 / (s * s)
}

fn spend_work(spent: &mut f64, budget: f64, units: usize) -> Result<(), KernelError> {
    *spent += units as f64;
    if *spent > budget {
        return Err(KernelError::precondition(
            "work-budget",
            format!("work:{}:budget:{budget}", *spent as u64),
        ));
    }
    Ok(())
}

/// Full geodesic voxel skin binding matching the `skin.bind` compute job contract.
pub fn bind_skin_geodesic_report(
    mesh: &EditMesh,
    bones: &[SkinBone],
    pins: &[(usize, usize)],
    params: &SkinBindParams,
) -> Result<SkinBindReport, KernelError> {
    if bones.is_empty() || bones.len() > 0xffff {
        return Err(KernelError::invalid_value("bones", "one to 65535 bones"));
    }
    let alive = mesh.vertices();
    let v_count = alive.len();
    if v_count == 0 || mesh.face_count() == 0 {
        return Err(KernelError::degenerate(
            "mesh",
            "the skinned region has faces",
        ));
    }
    let mut v_to_dense: Vec<i32> = vec![-1; mesh.vertex_high_water.max(0) as usize];
    let mut positions: Vec<Vec3> = Vec::with_capacity(v_count);
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for (di, &v) in alive.iter().enumerate() {
        v_to_dense[v as usize] = di as i32;
        let p = mesh.position(v);
        positions.push(p);
        for k in 0..3 {
            lo[k] = lo[k].min(p[k]);
            hi[k] = hi[k].max(p[k]);
        }
    }
    let extent = (hi[0] - lo[0]).max(hi[1] - lo[1]).max(hi[2] - lo[2]);
    let diagonal = length(sub(hi, lo)).max(1e-12);
    let size = (extent / (params.resolution as f64)).max(1e-12);
    let origin = [lo[0] - size, lo[1] - size, lo[2] - size];
    let count = |k: usize| -> usize { ((hi[k] - lo[k]) / size).ceil().max(1.0) as usize + 2 };
    let nx = count(0);
    let ny = count(1);
    let nz = count(2);
    let cell_count = nx * ny * nz;
    let mut spent = 0.0f64;
    spend_work(&mut spent, params.work_budget, cell_count)?;

    let mut tris: Vec<usize> = Vec::new();
    for f in mesh.faces() {
        let lp = mesh.face_vertices(f);
        for i in 1..lp.len().saturating_sub(1) {
            tris.push(v_to_dense[lp[0] as usize] as usize);
            tris.push(v_to_dense[lp[i] as usize] as usize);
            tris.push(v_to_dense[lp[i + 1] as usize] as usize);
        }
    }

    let mut state = vec![INTERIOR; cell_count];
    let cell_idx = |x: f64, k: usize, n: usize| -> usize {
        let raw = ((x - origin[k]) / size).floor() as isize;
        raw.clamp(0, (n as isize) - 1) as usize
    };
    let half = size * 0.5;
    for tri in tris.chunks_exact(3) {
        let a = positions[tri[0]];
        let b = positions[tri[1]];
        let c = positions[tri[2]];
        let rx0 = cell_idx(a[0].min(b[0]).min(c[0]), 0, nx);
        let rx1 = cell_idx(a[0].max(b[0]).max(c[0]), 0, nx);
        let ry0 = cell_idx(a[1].min(b[1]).min(c[1]), 1, ny);
        let ry1 = cell_idx(a[1].max(b[1]).max(c[1]), 1, ny);
        let rz0 = cell_idx(a[2].min(b[2]).min(c[2]), 2, nz);
        let rz1 = cell_idx(a[2].max(b[2]).max(c[2]), 2, nz);
        spend_work(
            &mut spent,
            params.work_budget,
            (rx1 - rx0 + 1) * (ry1 - ry0 + 1) * (rz1 - rz0 + 1),
        )?;
        for i in rx0..=rx1 {
            for j in ry0..=ry1 {
                for k in rz0..=rz1 {
                    let index = (k * ny + j) * nx + i;
                    if state[index] == SURFACE {
                        continue;
                    }
                    let center = [
                        origin[0] + (i as f64 + 0.5) * size,
                        origin[1] + (j as f64 + 0.5) * size,
                        origin[2] + (k as f64 + 0.5) * size,
                    ];
                    if triangle_box_overlap(center, half * (1.0 + 1e-6), a, b, c) {
                        state[index] = SURFACE;
                    }
                }
            }
        }
    }

    let mut stack = vec![0usize];
    state[0] = EXTERIOR;
    while let Some(index) = stack.pop() {
        let i = index % nx;
        let j = (index / nx) % ny;
        let k = index / (nx * ny);
        let neighbors = [
            (i.wrapping_sub(1), j, k, i > 0),
            (i + 1, j, k, i + 1 < nx),
            (i, j.wrapping_sub(1), k, j > 0),
            (i, j + 1, k, j + 1 < ny),
            (i, j, k.wrapping_sub(1), k > 0),
            (i, j, k + 1, k + 1 < nz),
        ];
        for (ii, jj, kk, ok) in neighbors {
            if !ok {
                continue;
            }
            let n = (kk * ny + jj) * nx + ii;
            if state[n] == INTERIOR {
                state[n] = EXTERIOR;
                stack.push(n);
            }
        }
    }
    let mut offsets = Vec::with_capacity(26);
    for dk in -1isize..=1 {
        for dj in -1isize..=1 {
            for di in -1isize..=1 {
                if di != 0 || dj != 0 || dk != 0 {
                    let step = ((di * di + dj * dj + dk * dk) as f64).sqrt() * size;
                    offsets.push((di, dj, dk, step));
                }
            }
        }
    }

    let nb = bones.len();
    spend_work(&mut spent, params.work_budget, v_count * nb)?;
    let mut dense = vec![0.0f64; v_count * nb];
    let mut reached = vec![0u8; v_count];
    let mut field = vec![f64::INFINITY; cell_count];
    let mut straight = vec![f64::INFINITY; cell_count];

    for (bi, bone) in bones.iter().enumerate() {
        spend_work(&mut spent, params.work_budget, cell_count)?;
        field.fill(f64::INFINITY);
        straight.fill(f64::INFINITY);
        let mut nearest = f64::INFINITY;
        for index in 0..cell_count {
            if state[index] == EXTERIOR {
                continue;
            }
            let i = index % nx;
            let j = (index / nx) % ny;
            let k = index / (nx * ny);
            let d = bone_distance(
                bone,
                [
                    origin[0] + (i as f64 + 0.5) * size,
                    origin[1] + (j as f64 + 0.5) * size,
                    origin[2] + (k as f64 + 0.5) * size,
                ],
            );
            straight[index] = d;
            if d < nearest {
                nearest = d;
            }
        }
        let reach = nearest + size * 3.0_f64.sqrt();
        let mut queue: Vec<usize> = Vec::new();
        for index in 0..cell_count {
            if straight[index] <= reach {
                field[index] = straight[index];
                queue.push(index);
            }
        }
        let mut head = 0usize;
        while head < queue.len() {
            if (head & 1023) == 0 {
                spend_work(&mut spent, params.work_budget, 1024 * 26)?;
            }
            let index = queue[head];
            head += 1;
            let i = (index % nx) as isize;
            let j = ((index / nx) % ny) as isize;
            let k = (index / (nx * ny)) as isize;
            let cur = field[index];
            for &(di, dj, dk, step) in &offsets {
                let ii = i + di;
                let jj = j + dj;
                let kk = k + dk;
                if ii < 0
                    || jj < 0
                    || kk < 0
                    || ii >= nx as isize
                    || jj >= ny as isize
                    || kk >= nz as isize
                {
                    continue;
                }
                let n = ((kk as usize) * ny + (jj as usize)) * nx + (ii as usize);
                if state[n] == EXTERIOR {
                    continue;
                }
                let cand = cur + step;
                if cand < field[n] {
                    field[n] = cand;
                    queue.push(n);
                }
            }
        }

        for (v, &p) in positions.iter().enumerate() {
            let ci = cell_idx(p[0], 0, nx) as isize;
            let cj = cell_idx(p[1], 1, ny) as isize;
            let ck = cell_idx(p[2], 2, nz) as isize;
            let mut best = f64::INFINITY;
            let own_idx = ((ck as usize) * ny + (cj as usize)) * nx + (ci as usize);
            if field[own_idx].is_finite() {
                let center = [
                    origin[0] + (ci as f64 + 0.5) * size,
                    origin[1] + (cj as f64 + 0.5) * size,
                    origin[2] + (ck as f64 + 0.5) * size,
                ];
                best = field[own_idx] + length(sub(center, p));
            } else {
                for &(di, dj, dk, _) in &offsets {
                    let ii = ci + di;
                    let jj = cj + dj;
                    let kk = ck + dk;
                    if ii < 0
                        || jj < 0
                        || kk < 0
                        || ii >= nx as isize
                        || jj >= ny as isize
                        || kk >= nz as isize
                    {
                        continue;
                    }
                    let idx = ((kk as usize) * ny + (jj as usize)) * nx + (ii as usize);
                    if !field[idx].is_finite() {
                        continue;
                    }
                    let center = [
                        origin[0] + (ii as f64 + 0.5) * size,
                        origin[1] + (jj as f64 + 0.5) * size,
                        origin[2] + (kk as f64 + 0.5) * size,
                    ];
                    let cand = field[idx] + length(sub(center, p));
                    if cand < best {
                        best = cand;
                    }
                }
            }
            if best.is_finite() {
                dense[v * nb + bi] = skin_falloff(best, diagonal, params.stiffness);
                reached[v] = 1;
            }
        }
    }

    let mut unreached = 0usize;
    let mut unreached_verts = Vec::new();
    let mut unreached_pos = Vec::new();
    for v in 0..v_count {
        if reached[v] == 1 {
            continue;
        }
        unreached += 1;
        for (bi, bone) in bones.iter().enumerate() {
            dense[v * nb + bi] =
                skin_falloff(bone_distance(bone, positions[v]), diagonal, params.stiffness);
        }
        if unreached_verts.len() < SKIN_MAX_LOCATIONS {
            unreached_verts.push(v as i32);
            unreached_pos.push(positions[v]);
        }
    }

    for v in 0..v_count {
        let mut total = 0.0;
        for bi in 0..nb {
            total += dense[v * nb + bi];
        }
        if total > 0.0 {
            for bi in 0..nb {
                dense[v * nb + bi] /= total;
            }
        }
    }

    let mut pinned = vec![-1i32; v_count];
    for &(v, b) in pins {
        if v < v_count && b < nb {
            pinned[v] = b as i32;
        }
    }
    let apply_pins = |row: &mut [f64]| {
        for (v, &b) in pinned.iter().enumerate() {
            if b < 0 {
                continue;
            }
            let start = v * nb;
            row[start..start + nb].fill(0.0);
            row[start + (b as usize)] = 1.0;
        }
    };
    apply_pins(&mut dense);

    if params.smoothing > 0 {
        let mut edges: BTreeMap<(usize, usize), f64> = BTreeMap::new();
        for tri in tris.chunks_exact(3) {
            let p = [positions[tri[0]], positions[tri[1]], positions[tri[2]]];
            for corner in 0..3 {
                let o = p[corner];
                let a = (corner + 1) % 3;
                let b = (corner + 2) % 3;
                let u = sub(p[a], o);
                let v = sub(p[b], o);
                let area2 = length(cross(u, v));
                let cot = if area2 > 1e-20 {
                    dot(u, v) / area2
                } else {
                    0.0
                };
                let w = cot.clamp(1e-3, 1e3) * 0.5;
                let va = tri[a];
                let vb = tri[b];
                let key = if va < vb { (va, vb) } else { (vb, va) };
                *edges.entry(key).or_insert(0.0) += w;
            }
        }
        let mut lists: Vec<Vec<(usize, f64)>> = vec![Vec::new(); v_count];
        for ((a, b), w) in edges {
            lists[a].push((b, w));
            lists[b].push((a, w));
        }
        let total_nbrs: usize = lists.iter().map(|l| l.len()).sum();
        let mut next = vec![0.0f64; v_count * nb];
        let alpha = params.smoothing_strength;
        for _ in 0..params.smoothing {
            spend_work(&mut spent, params.work_budget, dense.len() + total_nbrs * nb)?;
            for v in 0..v_count {
                let nbrs = &lists[v];
                let total: f64 = nbrs.iter().map(|&(_, w)| w).sum();
                for bi in 0..nb {
                    let own = dense[v * nb + bi];
                    if total <= 0.0 {
                        next[v * nb + bi] = own;
                    } else {
                        let mut sum = 0.0;
                        for &(n, w) in nbrs {
                            sum += w * dense[n * nb + bi];
                        }
                        next[v * nb + bi] = (1.0 - alpha) * own + (alpha * sum) / total;
                    }
                }
            }
            apply_pins(&mut next);
            std::mem::swap(&mut dense, &mut next);
        }
    }

    let mut joints = vec![0u16; v_count * SKIN_INFLUENCES];
    let mut weights = vec![0.0f32; v_count * SKIN_INFLUENCES];
    let mut used = 0usize;
    let mut max_used = 0usize;
    let mut pruned = 0usize;
    let mut row: Vec<(usize, f64)> = Vec::with_capacity(nb);
    for v in 0..v_count {
        row.clear();
        let mut nonzero = 0usize;
        for bi in 0..nb {
            let w = dense[v * nb + bi];
            if w > 0.0 {
                nonzero += 1;
            }
            row.push((bi, w));
        }
        row.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let mut kept: Vec<(usize, f64)> = Vec::with_capacity(params.max_influences);
        for (i, &(bi, w)) in row.iter().take(params.max_influences).enumerate() {
            if i == 0 || w >= params.prune {
                kept.push((bi, w));
            }
        }
        pruned += nonzero.saturating_sub(kept.len());
        let total: f64 = kept.iter().map(|&(_, w)| w).sum();
        for (i, &(bi, w)) in kept.iter().enumerate() {
            joints[v * SKIN_INFLUENCES + i] = bi as u16;
            weights[v * SKIN_INFLUENCES + i] = if total > 0.0 {
                (w / total) as f32
            } else if i == 0 {
                1.0
            } else {
                0.0
            };
        }
        used += kept.len();
        max_used = max_used.max(kept.len());
    }

    let domain_cells = state.iter().filter(|&&s| s != EXTERIOR).count();
    Ok(SkinBindReport {
        joints,
        weights,
        vertex_count: v_count,
        cells: cell_count,
        domain_cells,
        cell_size: size,
        unreached,
        mean_influences: (used as f64) / (v_count as f64),
        max_influences: max_used,
        pruned,
        unreached_verts,
        unreached_pos,
    })
}
