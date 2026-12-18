//! UE 5.8.1-aligned adaptive multi-card builder (`MeshCardBuild`) for Lumen Surface Cache.
//!
//! Projects mesh triangles into the 6 canonical axis-aligned card frames (`CARD_AXIS_FRAMES`)
//! onto a compact `16x16x24` `(u, v, depth)` voxel grid using a single reusable `CardBuildScratch`
//! buffer (zero per-direction heap allocations), peels self-occluded depth layers along each
//! projection ray, merges non-occluding same-layer clusters under the exact Reverse-Z ortho
//! near-plane clipping invariant, and adaptively selects up to `SC_MAX_CARDS_PER_MESH` (32)
//! cards per submesh.
//!
//! Convex / unoccluded meshes exit early with `<= 6` cards (1 per populated direction); concave
//! or merged multi-layer meshes add interior depth-layer cards until every direction reaches
//! `>= 97%` surface-area coverage or marginal clusters drop below `1.2%` of directional area.

use crate::surface_cache::{shuffle_card_axes, CARD_AXIS_FRAMES};
use forgeax_render_kernel_core::scene::SubmeshRange;

/// Hard hardware ceiling matching the 32-bit `CardLookup[6]` bitmask in `GpuMeshCards`.
pub const SC_MAX_CARDS_PER_MESH: usize = 32;

const GRID_U: usize = 16;
const GRID_V: usize = 16;
const GRID_D: usize = 24;
const GRID_UV: usize = GRID_U * GRID_V;
const GRID_TOTAL: usize = GRID_UV * GRID_D;

/// Minimum normal alignment (`dot(face_normal, card_axis_z)`) for a triangle to contribute to a
/// card projection direction. `1/sqrt(3) = 0.577 > 0.25`, so every non-degenerate triangle
/// contributes to at least one direction and grazing faces blend cleanly across adjacent axes.
const MIN_NORMAL_DOT: f32 = 0.25;

/// Minimum empty depth slices between two occupied runs in the same `(u, v)` column to classify
/// the back run as a distinct self-occluded depth layer (`2 / 24 = 8.3%` of box depth).
const MIN_OCCLUSION_GAP_SLICES: usize = 2;

/// Minimum fraction of a direction's area that must be occluded behind front geometry before
/// splitting a direction into multiple depth-layer cards.
const MIN_OCCLUDED_AREA_RATIO: f32 = 0.02;

/// Adaptive per-direction coverage target (`97%`) and marginal cluster cutoff (`1.2%`).
const TARGET_DIR_COVERAGE_RATIO: f32 = 0.97;
const MIN_CLUSTER_AREA_RATIO: f32 = 0.012;

/// One local-space card OBB template generated for a submesh.
#[derive(Clone, Copy, Debug)]
pub struct CardTemplateEntry {
    /// Canonical direction index `0..6` (`-X, +X, -Y, +Y, -Z, +Z`).
    pub dir_index: u8,
    /// True if this card belongs to an interior/split depth layer (uses tighter Z padding so the
    /// front plane never reaches into the occluding layer ahead of it).
    pub is_split_layer: bool,
    /// Tight mesh-local AABB min of the surface cluster covered by this card.
    pub local_min: [f32; 3],
    /// Tight mesh-local AABB max of the surface cluster covered by this card.
    pub local_max: [f32; 3],
}

/// Complete per-submesh card build result cached on `NativeMesh`.
#[derive(Clone, Debug)]
pub struct MeshCardBuildTemplate {
    /// Tight mesh-local AABB `(min, max)` of all finite vertices in this submesh.
    pub local_bounds: ([f32; 3], [f32; 3]),
    /// True when at least one valid finite triangle was processed.
    pub has_geometry: bool,
    /// Adaptively generated cards (`0..=SC_MAX_CARDS_PER_MESH`).
    pub cards: Vec<CardTemplateEntry>,
}

#[derive(Clone, Debug)]
struct DirCluster {
    dir_index: u8,
    is_split_layer: bool,
    area: f32,
    local_min: [f32; 3],
    local_max: [f32; 3],
    uv_mask: [u64; 4],
    d_min: u8,
    d_max: u8,
    /// Per-(u,v) minimum occupied depth slice inside this cluster (`255` = unoccupied).
    uv_front_d: [u8; GRID_UV],
}

impl DirCluster {
    fn new(dir_index: u8, is_split_layer: bool) -> Self {
        Self {
            dir_index,
            is_split_layer,
            area: 0.0,
            local_min: [f32::INFINITY; 3],
            local_max: [f32::NEG_INFINITY; 3],
            uv_mask: [0u64; 4],
            d_min: u8::MAX,
            d_max: 0,
            uv_front_d: [u8::MAX; GRID_UV],
        }
    }

    #[inline]
    fn add_cell(&mut self, u: usize, v: usize, d: usize, area: f32, mn: [f32; 3], mx: [f32; 3]) {
        self.area += area;
        for a in 0..3 {
            if mn[a] < self.local_min[a] {
                self.local_min[a] = mn[a];
            }
            if mx[a] > self.local_max[a] {
                self.local_max[a] = mx[a];
            }
        }
        let uv = u + v * GRID_U;
        self.uv_mask[uv >> 6] |= 1u64 << (uv & 63);
        let d_u8 = d as u8;
        if d_u8 < self.d_min {
            self.d_min = d_u8;
        }
        if d_u8 > self.d_max {
            self.d_max = d_u8;
        }
        if d_u8 < self.uv_front_d[uv] {
            self.uv_front_d[uv] = d_u8;
        }
    }

    fn uv_overlap_ratio(&self, other: &Self) -> f32 {
        let mut inter = 0u32;
        let mut cnt_a = 0u32;
        let mut cnt_b = 0u32;
        for i in 0..4 {
            inter += (self.uv_mask[i] & other.uv_mask[i]).count_ones();
            cnt_a += self.uv_mask[i].count_ones();
            cnt_b += other.uv_mask[i].count_ones();
        }
        let min_cnt = cnt_a.min(cnt_b).max(1);
        inter as f32 / min_cnt as f32
    }

    fn merge_from(&mut self, other: &Self) {
        self.area += other.area;
        for a in 0..3 {
            if other.local_min[a] < self.local_min[a] {
                self.local_min[a] = other.local_min[a];
            }
            if other.local_max[a] > self.local_max[a] {
                self.local_max[a] = other.local_max[a];
            }
        }
        for i in 0..4 {
            self.uv_mask[i] |= other.uv_mask[i];
        }
        self.d_min = self.d_min.min(other.d_min);
        self.d_max = self.d_max.max(other.d_max);
        for uv in 0..GRID_UV {
            if other.uv_front_d[uv] < self.uv_front_d[uv] {
                self.uv_front_d[uv] = other.uv_front_d[uv];
            }
        }
    }
}

/// Reusable workspace for adaptive card building (`~230 KiB`, allocated once per hydration batch).
pub struct CardBuildScratch {
    area: Vec<f32>,
    min_pos: Vec<[f32; 3]>,
    max_pos: Vec<[f32; 3]>,
    layer: Vec<u8>,
    visited: Vec<u8>,
    dirty_cells: Vec<u16>,
    col_depth_mask: [u32; GRID_UV],
    bfs_queue: Vec<u16>,
    tri_cache: Vec<([f32; 3], [f32; 3], [f32; 3], [f32; 3], f32)>,
}

impl Default for CardBuildScratch {
    fn default() -> Self {
        Self::new()
    }
}

impl CardBuildScratch {
    pub fn new() -> Self {
        Self {
            area: vec![0.0; GRID_TOTAL],
            min_pos: vec![[f32::INFINITY; 3]; GRID_TOTAL],
            max_pos: vec![[f32::NEG_INFINITY; 3]; GRID_TOTAL],
            layer: vec![0u8; GRID_TOTAL],
            visited: vec![0u8; GRID_TOTAL],
            dirty_cells: Vec::with_capacity(1024),
            col_depth_mask: [0u32; GRID_UV],
            bfs_queue: Vec::with_capacity(1024),
            tri_cache: Vec::new(),
        }
    }

    fn reset_grid(&mut self) {
        for &cell_idx in &self.dirty_cells {
            let i = cell_idx as usize;
            self.area[i] = 0.0;
            self.min_pos[i] = [f32::INFINITY; 3];
            self.max_pos[i] = [f32::NEG_INFINITY; 3];
            self.layer[i] = 0;
            self.visited[i] = 0;
        }
        self.dirty_cells.clear();
        self.col_depth_mask.fill(0);
    }

    #[inline]
    fn stamp_cell(&mut self, u: usize, v: usize, d: usize, w_area: f32, mn: [f32; 3], mx: [f32; 3]) {
        let uv = u + v * GRID_U;
        let idx = uv * GRID_D + d;
        if self.area[idx] == 0.0 {
            self.dirty_cells.push(idx as u16);
            self.min_pos[idx] = mn;
            self.max_pos[idx] = mx;
        } else {
            let cur_mn = &mut self.min_pos[idx];
            let cur_mx = &mut self.max_pos[idx];
            for a in 0..3 {
                if mn[a] < cur_mn[a] {
                    cur_mn[a] = mn[a];
                }
                if mx[a] > cur_mx[a] {
                    cur_mx[a] = mx[a];
                }
            }
        }
        self.area[idx] += w_area;
        self.col_depth_mask[uv] |= 1u32 << d;
    }
}

#[inline]
fn sub3(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
fn cross3(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn dot3(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn read_pos(vb_slice: &[u8], pos_offset: usize, pos_stride: usize, vi: usize) -> Option<[f32; 3]> {
    let base = pos_offset.checked_add(vi.checked_mul(pos_stride)?)?;
    if base + 12 > vb_slice.len() {
        return None;
    }
    let x = f32::from_le_bytes(vb_slice[base..base + 4].try_into().ok()?);
    let y = f32::from_le_bytes(vb_slice[base + 4..base + 8].try_into().ok()?);
    let z = f32::from_le_bytes(vb_slice[base + 8..base + 12].try_into().ok()?);
    if x.is_finite() && y.is_finite() && z.is_finite() {
        Some([x, y, z])
    } else {
        None
    }
}

#[inline]
fn coord_to_cell(v: f32, grid: usize) -> usize {
    let clamped = (v.clamp(0.0, 0.999999) * grid as f32) as usize;
    clamped.min(grid - 1)
}

/// Checks whether merging `a` and `b` preserves the Reverse-Z ortho near-plane non-occlusion
/// invariant: no occupied cell in `col_depth_mask` at any `(u, v)` of `a` or `b` may lie
/// strictly in front of that cluster's surface while remaining behind `merged_d_min`.
fn can_merge_without_occlusion(a: &DirCluster, b: &DirCluster, col_depth_mask: &[u32; GRID_UV]) -> bool {
    if a.uv_overlap_ratio(b) > 0.05 {
        return false;
    }
    let merged_d_min = a.d_min.min(b.d_min);
    let merged_d_max = a.d_max.max(b.d_max);
    // Avoid merging clusters across vast depth spans that would swallow unrelated interior space.
    if (merged_d_max - merged_d_min) > (GRID_D as u8 / 2) && a.is_split_layer {
        return false;
    }
    for uv in 0..GRID_UV {
        let front_d = a.uv_front_d[uv].min(b.uv_front_d[uv]);
        if front_d == u8::MAX || front_d <= merged_d_min {
            continue;
        }
        // Check if any occupied slice exists in [merged_d_min, front_d - 1] at this (u, v) column.
        let mask_below_front = (1u32 << front_d) - 1;
        let mask_below_min = (1u32 << merged_d_min) - 1;
        let in_slab_in_front = col_depth_mask[uv] & (mask_below_front & !mask_below_min);
        if in_slab_in_front != 0 {
            return false;
        }
    }
    true
}

/// Builds per-direction candidate clusters from the triangles cached in `scratch.tri_cache`.
fn build_direction_clusters(
    scratch: &mut CardBuildScratch,
    dir_idx: usize,
    box_center: [f32; 3],
    box_extent: [f32; 3],
) -> (f32, Vec<DirCluster>) {
    scratch.reset_grid();
    let frame = &CARD_AXIS_FRAMES[dir_idx];
    let dir_n = frame.axis_z;
    let card_ext = [
        (shuffle_card_axes(box_extent, frame.packed_axes)[0].abs()).max(1e-4),
        (shuffle_card_axes(box_extent, frame.packed_axes)[1].abs()).max(1e-4),
        (shuffle_card_axes(box_extent, frame.packed_axes)[2].abs()).max(1e-4),
    ];
    let inv_2ex = 0.5 / card_ext[0];
    let inv_2ey = 0.5 / card_ext[1];
    let inv_2ez = 0.5 / card_ext[2];

    let mut dir_total_area = 0.0f32;
    let mut dir_min = [f32::INFINITY; 3];
    let mut dir_max = [f32::NEG_INFINITY; 3];

    let tri_count = scratch.tri_cache.len();
    for ti in 0..tri_count {
        let (p0, p1, p2, un, tri_area) = scratch.tri_cache[ti];
        let nd = dot3(un, dir_n);
        if nd <= MIN_NORMAL_DOT {
            continue;
        }
        let w_area = tri_area * nd;
        dir_total_area += w_area;

        let tri_mn = [
            p0[0].min(p1[0]).min(p2[0]),
            p0[1].min(p1[1]).min(p2[1]),
            p0[2].min(p1[2]).min(p2[2]),
        ];
        let tri_mx = [
            p0[0].max(p1[0]).max(p2[0]),
            p0[1].max(p1[1]).max(p2[1]),
            p0[2].max(p1[2]).max(p2[2]),
        ];
        for a in 0..3 {
            if tri_mn[a] < dir_min[a] {
                dir_min[a] = tri_mn[a];
            }
            if tri_mx[a] > dir_max[a] {
                dir_max[a] = tri_mx[a];
            }
        }

        let map_pt = |p: [f32; 3]| -> [f32; 3] {
            let c = shuffle_card_axes(sub3(p, box_center), frame.packed_axes);
            [
                c[0] * inv_2ex + 0.5,
                c[1] * inv_2ey + 0.5,
                0.5 - c[2] * inv_2ez,
            ]
        };
        let q0 = map_pt(p0);
        let q1 = map_pt(p1);
        let q2 = map_pt(p2);

        let u_min = coord_to_cell(q0[0].min(q1[0]).min(q2[0]), GRID_U);
        let u_max = coord_to_cell(q0[0].max(q1[0]).max(q2[0]), GRID_U);
        let v_min = coord_to_cell(q0[1].min(q1[1]).min(q2[1]), GRID_V);
        let v_max = coord_to_cell(q0[1].max(q1[1]).max(q2[1]), GRID_V);

        if u_min == u_max && v_min == v_max {
            let d = coord_to_cell((q0[2] + q1[2] + q2[2]) * (1.0 / 3.0), GRID_D);
            scratch.stamp_cell(u_min, v_min, d, w_area, tri_mn, tri_mx);
        } else {
            // Rasterize multi-cell triangles across their covered (u, v) cells so large walls/floors
            // accurately populate occlusion columns and depth layers.
            let e01_u = q1[0] - q0[0];
            let e01_v = q1[1] - q0[1];
            let e02_u = q2[0] - q0[0];
            let e02_v = q2[1] - q0[1];
            let det = e01_u * e02_v - e01_v * e02_u;
            let inv_det = if det.abs() > 1e-8 { 1.0 / det } else { 0.0 };
            let span_count = ((u_max - u_min + 1) * (v_max - v_min + 1)) as f32;
            let per_cell_area = w_area / span_count;
            let centroid_d = coord_to_cell((q0[2] + q1[2] + q2[2]) * (1.0 / 3.0), GRID_D);
            let mut stamped_any = false;

            for v in v_min..=v_max {
                let vc = (v as f32 + 0.5) / GRID_V as f32;
                for u in u_min..=u_max {
                    let uc = (u as f32 + 0.5) / GRID_U as f32;
                    let (b1, b2) = if inv_det != 0.0 {
                        let du = uc - q0[0];
                        let dv = vc - q0[1];
                        let w1 = (du * e02_v - dv * e02_u) * inv_det;
                        let w2 = (e01_u * dv - e01_v * du) * inv_det;
                        // Allow half-cell tolerance so thin/sliver quads still rasterize cleanly.
                        if w1 < -0.15 || w2 < -0.15 || (w1 + w2) > 1.15 {
                            continue;
                        }
                        let c1 = w1.clamp(0.0, 1.0);
                        let c2 = w2.clamp(0.0, 1.0 - c1);
                        (c1, c2)
                    } else {
                        (1.0 / 3.0, 1.0 / 3.0)
                    };
                    let b0 = 1.0 - b1 - b2;
                    let d_val = b0 * q0[2] + b1 * q1[2] + b2 * q2[2];
                    let d = coord_to_cell(d_val, GRID_D);
                    let pt = [
                        b0 * p0[0] + b1 * p1[0] + b2 * p2[0],
                        b0 * p0[1] + b1 * p1[1] + b2 * p2[1],
                        b0 * p0[2] + b1 * p1[2] + b2 * p2[2],
                    ];
                    scratch.stamp_cell(u, v, d, per_cell_area, pt, pt);
                    stamped_any = true;
                }
            }
            if !stamped_any {
                let u_c = (u_min + u_max) / 2;
                let v_c = (v_min + v_max) / 2;
                scratch.stamp_cell(u_c, v_c, centroid_d, w_area, tri_mn, tri_mx);
            }
        }
    }

    if dir_total_area <= 1e-8 || scratch.dirty_cells.is_empty() {
        return (0.0, Vec::new());
    }

    // Peel depth layers per (u, v) column and measure total occluded area.
    let mut occluded_area = 0.0f32;
    let mut max_layer = 0u8;
    for uv in 0..GRID_UV {
        let mask = scratch.col_depth_mask[uv];
        if mask == 0 {
            continue;
        }
        let mut cur_layer = 0u8;
        let mut gap_slices = 0usize;
        let mut seen_any = false;
        let base = uv * GRID_D;
        for d in 0..GRID_D {
            if (mask & (1u32 << d)) != 0 {
                if seen_any && gap_slices >= MIN_OCCLUSION_GAP_SLICES {
                    cur_layer = cur_layer.saturating_add(1);
                    if cur_layer > max_layer {
                        max_layer = cur_layer;
                    }
                }
                seen_any = true;
                gap_slices = 0;
                scratch.layer[base + d] = cur_layer;
                if cur_layer > 0 {
                    occluded_area += scratch.area[base + d];
                }
            } else if seen_any {
                gap_slices += 1;
            }
        }
    }

    // Occlusion-gated early exit: unoccluded / convex directions need only 1 tight outer card.
    if max_layer == 0 || occluded_area < dir_total_area * MIN_OCCLUDED_AREA_RATIO {
        let mut single = DirCluster::new(dir_idx as u8, false);
        single.area = dir_total_area;
        single.local_min = dir_min;
        single.local_max = dir_max;
        single.d_min = 0;
        single.d_max = (GRID_D - 1) as u8;
        return (dir_total_area, vec![single]);
    }

    // Extract connected components per depth layer using reusable BFS queue.
    let mut raw_clusters: Vec<(u8, DirCluster)> = Vec::new();
    let dirty_len = scratch.dirty_cells.len();
    for di in 0..dirty_len {
        let start_idx = scratch.dirty_cells[di] as usize;
        if scratch.visited[start_idx] != 0 || scratch.area[start_idx] <= 0.0 {
            continue;
        }
        let seed_layer = scratch.layer[start_idx];
        let mut cluster = DirCluster::new(dir_idx as u8, seed_layer > 0);
        scratch.visited[start_idx] = 1;
        scratch.bfs_queue.clear();
        scratch.bfs_queue.push(start_idx as u16);

        let mut head = 0usize;
        while head < scratch.bfs_queue.len() {
            let cur = scratch.bfs_queue[head] as usize;
            head += 1;
            let uv = cur / GRID_D;
            let d = cur % GRID_D;
            let u = uv % GRID_U;
            let v = uv / GRID_U;
            cluster.add_cell(
                u,
                v,
                d,
                scratch.area[cur],
                scratch.min_pos[cur],
                scratch.max_pos[cur],
            );

            let u0 = u.saturating_sub(1);
            let u1 = (u + 1).min(GRID_U - 1);
            let v0 = v.saturating_sub(1);
            let v1 = (v + 1).min(GRID_V - 1);
            let d0 = d.saturating_sub(2);
            let d1 = (d + 2).min(GRID_D - 1);
            for nv in v0..=v1 {
                for nu in u0..=u1 {
                    let nbase = (nu + nv * GRID_U) * GRID_D;
                    for nd in d0..=d1 {
                        let nidx = nbase + nd;
                        if scratch.visited[nidx] == 0
                            && scratch.area[nidx] > 0.0
                            && scratch.layer[nidx] == seed_layer
                        {
                            scratch.visited[nidx] = 1;
                            scratch.bfs_queue.push(nidx as u16);
                        }
                    }
                }
            }
        }
        raw_clusters.push((seed_layer, cluster));
    }

    // Merge all layer-0 clusters into a single unoccluded outer card (nothing sits in front of
    // layer 0, so one outer card captures the entire exterior shell cleanly and preserves card
    // budget for occluded interior layers).
    let mut layer0: Option<DirCluster> = None;
    let mut interior: Vec<DirCluster> = Vec::new();
    for (lyr, c) in raw_clusters {
        if lyr == 0 {
            match &mut layer0 {
                Some(base) => base.merge_from(&c),
                None => layer0 = Some(c),
            }
        } else {
            interior.push(c);
        }
    }

    // Greedily merge non-occluding interior clusters (largest first) under the exact Reverse-Z
    // ortho near-plane clipping invariant.
    interior.sort_unstable_by(|a, b| b.area.total_cmp(&a.area));
    let mut merged_interior: Vec<DirCluster> = Vec::new();
    for cand in interior {
        let mut merged_into = false;
        for existing in &mut merged_interior {
            if can_merge_without_occlusion(existing, &cand, &scratch.col_depth_mask) {
                existing.merge_from(&cand);
                merged_into = true;
                break;
            }
        }
        if !merged_into {
            merged_interior.push(cand);
        }
    }

    let mut out = Vec::with_capacity(merged_interior.len() + 1);
    if let Some(mut l0) = layer0 {
        l0.is_split_layer = false;
        out.push(l0);
    }
    out.extend(merged_interior);
    (dir_total_area, out)
}

/// Builds one adaptive `MeshCardBuildTemplate` for a single triangle range (submesh or full mesh).
fn build_single_range_template(
    scratch: &mut CardBuildScratch,
    vb_slice: &[u8],
    vertex_count: u32,
    pos_offset: usize,
    pos_stride: usize,
    indices: Option<&[u32]>,
    submesh: Option<&SubmeshRange>,
) -> MeshCardBuildTemplate {
    scratch.tri_cache.clear();
    let mut bmin = [f32::INFINITY; 3];
    let mut bmax = [f32::NEG_INFINITY; 3];
    let mut any_pos = false;

    let mut push_tri = |p0: [f32; 3], p1: [f32; 3], p2: [f32; 3]| {
        for p in [p0, p1, p2] {
            for a in 0..3 {
                if p[a] < bmin[a] {
                    bmin[a] = p[a];
                }
                if p[a] > bmax[a] {
                    bmax[a] = p[a];
                }
            }
        }
        any_pos = true;
        let e1 = sub3(p1, p0);
        let e2 = sub3(p2, p0);
        let n = cross3(e1, e2);
        let len_sq = dot3(n, n);
        if len_sq <= 1e-16 || !len_sq.is_finite() {
            return;
        }
        let len = len_sq.sqrt();
        let inv_len = 1.0 / len;
        let un = [n[0] * inv_len, n[1] * inv_len, n[2] * inv_len];
        scratch.tri_cache.push((p0, p1, p2, un, 0.5 * len));
    };

    if let Some(sm) = submesh {
        if let (Some(idx), true) = (indices, sm.index_count >= 3) {
            let start = (sm.first_index as usize).min(idx.len());
            let end = start.saturating_add(sm.index_count as usize).min(idx.len());
            let mut i = start;
            while i + 2 < end {
                let v0 = i64::from(idx[i]) + i64::from(sm.base_vertex);
                let v1 = i64::from(idx[i + 1]) + i64::from(sm.base_vertex);
                let v2 = i64::from(idx[i + 2]) + i64::from(sm.base_vertex);
                i += 3;
                if v0 < 0
                    || v1 < 0
                    || v2 < 0
                    || v0 >= i64::from(vertex_count)
                    || v1 >= i64::from(vertex_count)
                    || v2 >= i64::from(vertex_count)
                {
                    continue;
                }
                if let (Some(p0), Some(p1), Some(p2)) = (
                    read_pos(vb_slice, pos_offset, pos_stride, v0 as usize),
                    read_pos(vb_slice, pos_offset, pos_stride, v1 as usize),
                    read_pos(vb_slice, pos_offset, pos_stride, v2 as usize),
                ) {
                    push_tri(p0, p1, p2);
                }
            }
        } else if sm.vertex_count >= 3 {
            let start = (sm.first_vertex as usize).min(vertex_count as usize);
            let end = start
                .saturating_add(sm.vertex_count as usize)
                .min(vertex_count as usize);
            let mut i = start;
            while i + 2 < end {
                if let (Some(p0), Some(p1), Some(p2)) = (
                    read_pos(vb_slice, pos_offset, pos_stride, i),
                    read_pos(vb_slice, pos_offset, pos_stride, i + 1),
                    read_pos(vb_slice, pos_offset, pos_stride, i + 2),
                ) {
                    push_tri(p0, p1, p2);
                }
                i += 3;
            }
        }
    } else if let Some(idx) = indices {
        let mut i = 0usize;
        while i + 2 < idx.len() {
            let v0 = idx[i] as usize;
            let v1 = idx[i + 1] as usize;
            let v2 = idx[i + 2] as usize;
            i += 3;
            if v0 >= vertex_count as usize
                || v1 >= vertex_count as usize
                || v2 >= vertex_count as usize
            {
                continue;
            }
            if let (Some(p0), Some(p1), Some(p2)) = (
                read_pos(vb_slice, pos_offset, pos_stride, v0),
                read_pos(vb_slice, pos_offset, pos_stride, v1),
                read_pos(vb_slice, pos_offset, pos_stride, v2),
            ) {
                push_tri(p0, p1, p2);
            }
        }
    } else {
        let mut i = 0usize;
        while i + 2 < vertex_count as usize {
            if let (Some(p0), Some(p1), Some(p2)) = (
                read_pos(vb_slice, pos_offset, pos_stride, i),
                read_pos(vb_slice, pos_offset, pos_stride, i + 1),
                read_pos(vb_slice, pos_offset, pos_stride, i + 2),
            ) {
                push_tri(p0, p1, p2);
            }
            i += 3;
        }
    }

    if !any_pos || scratch.tri_cache.is_empty() {
        return MeshCardBuildTemplate {
            local_bounds: ([0.0; 3], [0.0; 3]),
            has_geometry: false,
            cards: Vec::new(),
        };
    }

    let box_center = [
        0.5 * (bmin[0] + bmax[0]),
        0.5 * (bmin[1] + bmax[1]),
        0.5 * (bmin[2] + bmax[2]),
    ];
    let box_extent = [
        (0.5 * (bmax[0] - bmin[0])).max(1e-4),
        (0.5 * (bmax[1] - bmin[1])).max(1e-4),
        (0.5 * (bmax[2] - bmin[2])).max(1e-4),
    ];

    let mut dir_totals = [0.0f32; 6];
    let mut dir_covered = [0.0f32; 6];
    let mut selected: Vec<CardTemplateEntry> = Vec::with_capacity(12);
    let mut extra_candidates: Vec<DirCluster> = Vec::new();

    for d in 0..6 {
        let (total_a, mut clusters) =
            build_direction_clusters(scratch, d, box_center, box_extent);
        dir_totals[d] = total_a;
        if clusters.is_empty() {
            continue;
        }
        // Guarantee the primary exterior cluster for each populated direction first.
        clusters.sort_unstable_by(|a, b| {
            a.is_split_layer
                .cmp(&b.is_split_layer)
                .then_with(|| b.area.total_cmp(&a.area))
        });
        let primary = clusters.remove(0);
        dir_covered[d] += primary.area;
        selected.push(CardTemplateEntry {
            dir_index: primary.dir_index,
            is_split_layer: primary.is_split_layer,
            local_min: primary.local_min,
            local_max: primary.local_max,
        });
        extra_candidates.extend(clusters);
    }

    // Adaptively add occluded interior depth-layer cards in descending area order until each
    // direction reaches >= 97% coverage, marginal clusters fall below 1.2% of directional area,
    // or the 32-card hardware bitmask ceiling is reached.
    extra_candidates.sort_unstable_by(|a, b| b.area.total_cmp(&a.area));
    for cand in extra_candidates {
        if selected.len() >= SC_MAX_CARDS_PER_MESH {
            break;
        }
        let d = cand.dir_index as usize;
        let dir_total = dir_totals[d];
        if dir_total <= 0.0 {
            continue;
        }
        if dir_covered[d] >= dir_total * TARGET_DIR_COVERAGE_RATIO {
            continue;
        }
        if cand.area < dir_total * MIN_CLUSTER_AREA_RATIO {
            continue;
        }
        dir_covered[d] += cand.area;
        selected.push(CardTemplateEntry {
            dir_index: cand.dir_index,
            is_split_layer: true,
            local_min: cand.local_min,
            local_max: cand.local_max,
        });
    }

    MeshCardBuildTemplate {
        local_bounds: (bmin, bmax),
        has_geometry: true,
        cards: selected,
    }
}

/// Builds adaptive multi-card templates for every submesh of a mesh (or a single 1-element list
/// when `submeshes` is empty), reusing one `CardBuildScratch` across the entire batch.
pub fn build_mesh_card_templates(
    scratch: &mut CardBuildScratch,
    vb_slice: &[u8],
    vertex_count: u32,
    pos_offset: u64,
    pos_stride: u64,
    indices: Option<&[u32]>,
    submeshes: &[SubmeshRange],
) -> Vec<MeshCardBuildTemplate> {
    if vertex_count == 0 || pos_stride < 12 {
        return Vec::new();
    }
    let p_off = pos_offset as usize;
    let p_stride = pos_stride as usize;
    if submeshes.is_empty() {
        return vec![build_single_range_template(
            scratch,
            vb_slice,
            vertex_count,
            p_off,
            p_stride,
            indices,
            None,
        )];
    }
    let mut out = Vec::with_capacity(submeshes.len());
    for sm in submeshes {
        out.push(build_single_range_template(
            scratch,
            vb_slice,
            vertex_count,
            p_off,
            p_stride,
            indices,
            Some(sm),
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn append_box(
        verts: &mut Vec<[f32; 3]>,
        indices: &mut Vec<u32>,
        cx: f32,
        cy: f32,
        cz: f32,
        hx: f32,
        hy: f32,
        hz: f32,
    ) {
        let faces: [[[f32; 3]; 4]; 6] = [
            // +Z
            [
                [cx - hx, cy - hy, cz + hz],
                [cx + hx, cy - hy, cz + hz],
                [cx + hx, cy + hy, cz + hz],
                [cx - hx, cy + hy, cz + hz],
            ],
            // -Z
            [
                [cx + hx, cy - hy, cz - hz],
                [cx - hx, cy - hy, cz - hz],
                [cx - hx, cy + hy, cz - hz],
                [cx + hx, cy + hy, cz - hz],
            ],
            // +Y
            [
                [cx - hx, cy + hy, cz + hz],
                [cx + hx, cy + hy, cz + hz],
                [cx + hx, cy + hy, cz - hz],
                [cx - hx, cy + hy, cz - hz],
            ],
            // -Y
            [
                [cx - hx, cy - hy, cz - hz],
                [cx + hx, cy - hy, cz - hz],
                [cx + hx, cy - hy, cz + hz],
                [cx - hx, cy - hy, cz + hz],
            ],
            // +X
            [
                [cx + hx, cy - hy, cz + hz],
                [cx + hx, cy - hy, cz - hz],
                [cx + hx, cy + hy, cz - hz],
                [cx + hx, cy + hy, cz + hz],
            ],
            // -X
            [
                [cx - hx, cy - hy, cz - hz],
                [cx - hx, cy - hy, cz + hz],
                [cx - hx, cy + hy, cz + hz],
                [cx - hx, cy + hy, cz - hz],
            ],
        ];
        for quad in faces {
            let base = verts.len() as u32;
            verts.extend_from_slice(&quad);
            indices.extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
        }
    }

    fn verts_to_bytes(verts: &[[f32; 3]]) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(verts.len() * 12);
        for v in verts {
            for c in v {
                bytes.extend_from_slice(&c.to_le_bytes());
            }
        }
        bytes
    }

    #[test]
    fn convex_cube_stays_at_six_cards() {
        let mut verts = Vec::new();
        let mut indices = Vec::new();
        append_box(&mut verts, &mut indices, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0);
        let vb = verts_to_bytes(&verts);
        let mut scratch = CardBuildScratch::new();
        let templates =
            build_mesh_card_templates(&mut scratch, &vb, verts.len() as u32, 0, 12, Some(&indices), &[]);
        assert_eq!(templates.len(), 1);
        let tpl = &templates[0];
        assert!(tpl.has_geometry);
        assert_eq!(tpl.cards.len(), 6, "convex cube must emit exactly 6 cards");
        assert!(tpl.cards.iter().all(|c| !c.is_split_layer));
    }

    #[test]
    fn four_pillar_colonnade_splits_occluded_layers_adaptively() {
        let mut verts = Vec::new();
        let mut indices = Vec::new();
        // 4 pillars aligned along Z so each pillar occludes the next along +Z/-Z,
        // while remaining completely unoccluded along ±X and ±Y.
        for i in 0..4 {
            let z = -4.5 + i as f32 * 3.0;
            append_box(&mut verts, &mut indices, 0.0, 0.0, z, 0.4, 2.0, 0.4);
        }
        let vb = verts_to_bytes(&verts);
        let mut scratch = CardBuildScratch::new();
        let templates =
            build_mesh_card_templates(&mut scratch, &vb, verts.len() as u32, 0, 12, Some(&indices), &[]);
        assert_eq!(templates.len(), 1);
        let tpl = &templates[0];
        assert!(tpl.has_geometry);
        let count_dir = |d: u8| tpl.cards.iter().filter(|c| c.dir_index == d).count();
        assert_eq!(count_dir(0), 1, "-X sees all 4 pillars without occlusion");
        assert_eq!(count_dir(1), 1, "+X sees all 4 pillars without occlusion");
        assert_eq!(count_dir(2), 1, "-Y sees all 4 pillars without occlusion");
        assert_eq!(count_dir(3), 1, "+Y sees all 4 pillars without occlusion");
        assert_eq!(count_dir(4), 4, "-Z must emit 4 depth-layer cards");
        assert_eq!(count_dir(5), 4, "+Z must emit 4 depth-layer cards");
        assert_eq!(tpl.cards.len(), 12, "adaptive total must be 12 (well below 32 ceiling)");
    }

    #[test]
    fn merged_two_row_colonnade_merges_non_occluding_pairs() {
        let mut verts = Vec::new();
        let mut indices = Vec::new();
        // 2 rows (X = -5, +5) x 6 pillars along Z -> 12 pillars total.
        // Non-occluding left/right pairs at the same Z depth should share a depth-layer card.
        for i in 0..6 {
            let z = -7.5 + i as f32 * 3.0;
            append_box(&mut verts, &mut indices, -5.0, 0.0, z, 0.4, 2.0, 0.4);
            append_box(&mut verts, &mut indices, 5.0, 0.0, z, 0.4, 2.0, 0.4);
        }
        let vb = verts_to_bytes(&verts);
        let mut scratch = CardBuildScratch::new();
        let templates =
            build_mesh_card_templates(&mut scratch, &vb, verts.len() as u32, 0, 12, Some(&indices), &[]);
        let tpl = &templates[0];
        let count_dir = |d: u8| tpl.cards.iter().filter(|c| c.dir_index == d).count();
        assert_eq!(count_dir(0), 2, "-X has 2 occluded rows");
        assert_eq!(count_dir(1), 2, "+X has 2 occluded rows");
        assert_eq!(count_dir(4), 6, "-Z has 6 depth layers (left+right merged)");
        assert_eq!(count_dir(5), 6, "+Z has 6 depth layers (left+right merged)");
        assert!(tpl.cards.len() <= 18 && tpl.cards.len() <= SC_MAX_CARDS_PER_MESH);
    }

    #[test]
    fn degenerate_and_nan_mesh_returns_empty_safely() {
        let verts = vec![
            [f32::NAN, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0],
            [0.0, 0.0, 0.0],
            [0.0, 0.0, 0.0],
        ];
        let vb = verts_to_bytes(&verts);
        let mut scratch = CardBuildScratch::new();
        let templates =
            build_mesh_card_templates(&mut scratch, &vb, verts.len() as u32, 0, 12, None, &[]);
        assert_eq!(templates.len(), 1);
        assert!(!templates[0].has_geometry);
        assert!(templates[0].cards.is_empty());
    }

    #[test]
    fn scratch_reuse_is_deterministic() {
        let mut verts = Vec::new();
        let mut indices = Vec::new();
        for i in 0..4 {
            append_box(&mut verts, &mut indices, 0.0, 0.0, i as f32 * 3.0, 0.5, 1.5, 0.5);
        }
        let vb = verts_to_bytes(&verts);
        let mut scratch = CardBuildScratch::new();
        let a = build_mesh_card_templates(&mut scratch, &vb, verts.len() as u32, 0, 12, Some(&indices), &[]);
        let b = build_mesh_card_templates(&mut scratch, &vb, verts.len() as u32, 0, 12, Some(&indices), &[]);
        assert_eq!(a[0].cards.len(), b[0].cards.len());
        for (ca, cb) in a[0].cards.iter().zip(b[0].cards.iter()) {
            assert_eq!(ca.dir_index, cb.dir_index);
            assert_eq!(ca.local_min, cb.local_min);
            assert_eq!(ca.local_max, cb.local_max);
        }
    }
}
