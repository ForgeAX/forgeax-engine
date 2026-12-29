//! UE 5.9.0-aligned adaptive multi-card builder (`MeshCardBuild`) for Lumen Surface Cache.
//!
//! Aligns with UE 5.9.0 `MeshCardRepresentationUtilities.cpp:259-688, 865-960` and
//! `LumenMeshCards.cpp:17, 134, 880-935`:
//! - **Adaptive Voxel Resolution**: extent-adaptive grid targeting `~0.20m` voxels up to
//!   `32x32x32` (`SC_MAX_VOXEL_GRID_DIM = 32`) using a single reusable `CardBuildScratch`
//!   buffer (zero per-direction heap allocations).
//! - **Hemisphere Visibility Interior-Face Culling**: builds a compact 4 KiB 3D occupancy bitset
//!   and area-weighted normal grid per submesh, running a fast 32-ray stratified hemisphere 3D DDA
//!   raycast per surfel to discard trapped interior surfels (`NumHits > 0.8 * N && NumBackFaceHits > 0.2 * N`)
//!   and weight retained surfels by `Coverage * (Visibility + 1.0)`.
//! - **Foliage / Mostly-Two-Sided Box Fallback (`bMostlyTwoSided`)**: emits 6 clean bounding-box
//!   cards (`SetCardsFromBounds`) instead of depth-peeling noisy interior leaf clusters.
//! - **`MeshCardsMinSize` Face Culling**: provides UE's `0.10m` (`0.01 m^2`) projected face area
//!   culling predicate with `0.2x` (`0.002 m^2`) emissive relaxation.

use crate::surface_cache::{shuffle_card_axes, shuffle_card_axes_abs, CARD_AXIS_FRAMES};
use forgeax_render_kernel_core::scene::SubmeshRange;

/// Hard hardware ceiling matching the 32-bit `CardLookup[6]` bitmask in `GpuMeshCards`.
pub const SC_MAX_CARDS_PER_MESH: usize = 32;

/// Target voxel size in meters (`0.20m`, within UE 5.9.0 `0.15m–0.25m` runtime card-build budget).
pub const SC_TARGET_VOXEL_SIZE_M: f32 = 0.20;
/// Maximum adaptive voxel grid dimension along any axis (`32x32x32` = `32768` voxels).
pub const SC_MAX_VOXEL_GRID_DIM: usize = 32;

/// UE 5.9.0 `r.LumenScene.SurfaceCache.MeshCardsMinSize = 10.0 cm` (`0.10 m`, `LumenMeshCards.cpp:17`).
pub const SC_MESH_CARDS_MIN_SIZE_M: f32 = 0.10;
/// UE 5.9.0 emissive face area relaxation (`0.2x`, `LumenMeshCards.cpp:134`).
pub const SC_MESH_CARDS_EMISSIVE_AREA_SCALE: f32 = 0.2;

const MAX_GRID_UV: usize = SC_MAX_VOXEL_GRID_DIM * SC_MAX_VOXEL_GRID_DIM; // 1024
const MAX_GRID_TOTAL: usize = MAX_GRID_UV * SC_MAX_VOXEL_GRID_DIM; // 32768 (fits in u16)
const OCC_WORDS: usize = MAX_GRID_TOTAL / 64; // 512 u64s = 4 KiB
const UV_MASK_WORDS: usize = MAX_GRID_UV / 64; // 16 u64s = 128 B

/// UE 5.9.0 `NumRayDirectionsOverHemisphere = 32` (`MeshCardRepresentationUtilities.cpp:705`).
const NUM_HEMISPHERE_RAYS: usize = 32;
/// UE 5.9.0 `ComputeSurfelVisibility` discard thresholds (`MeshCardRepresentationUtilities.cpp:337-339`).
const SURFEL_VIS_MIN_HIT_FRACTION: f32 = 0.8;
const SURFEL_VIS_MIN_BACKFACE_FRACTION: f32 = 0.2;

/// Minimum normal alignment (`dot(face_normal, card_axis_z)`) for a triangle to contribute to a
/// card projection direction. `1/sqrt(3) = 0.577 > 0.25`, so every non-degenerate triangle
/// contributes to at least one direction and grazing faces blend cleanly across adjacent axes.
const MIN_NORMAL_DOT: f32 = 0.25;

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
    /// True when this template marks a mostly-two-sided / foliage mesh (`SetCardsFromBounds`).
    pub mostly_two_sided: bool,
    /// Adaptively generated or cooked cards (`0..=SC_MAX_CARDS_PER_MESH`).
    pub cards: Vec<CardTemplateEntry>,
}

/// Maps a unit local-space outward normal to the closest canonical 6-axis card direction index
/// (`0=-X, 1=+X, 2=-Y, 3=+Y, 4=-Z, 5=+Z`).
#[inline]
pub fn normal_to_card_dir_index(n: [f32; 3]) -> u8 {
    let ax = n[0].abs();
    let ay = n[1].abs();
    let az = n[2].abs();
    if ax >= ay && ax >= az {
        if n[0] >= 0.0 {
            1
        } else {
            0
        }
    } else if ay >= az {
        if n[1] >= 0.0 {
            3
        } else {
            2
        }
    } else if n[2] >= 0.0 {
        5
    } else {
        4
    }
}

/// Converts a cooked offline `MeshCardLayout` artifact (`@forgeax/engine-geometry`) directly into
/// a runtime `MeshCardBuildTemplate`, bypassing GPU VB/IB staging readbacks and runtime voxel-DDA
/// card fitting. Returns `None` if the cooked payload has non-finite bounds/extents or zero valid
/// cards (allowing transparent fallback to the runtime builder).
pub fn build_cooked_card_template(
    layout: &crate::types::NativeMeshCardLayout,
) -> Option<MeshCardBuildTemplate> {
    let bmin = layout.bounds.min;
    let bmax = layout.bounds.max;
    for a in 0..3 {
        if !bmin[a].is_finite() || !bmax[a].is_finite() || bmin[a] > bmax[a] {
            return None;
        }
    }
    if layout.mostly_two_sided && layout.cards.is_empty() {
        return Some(MeshCardBuildTemplate {
            local_bounds: (bmin, bmax),
            has_geometry: true,
            mostly_two_sided: true,
            cards: build_cards_from_bounds(bmin, bmax),
        });
    }
    struct ParsedCard {
        dir_index: u8,
        explicit_split: Option<bool>,
        front_z: f32,
        local_min: [f32; 3],
        local_max: [f32; 3],
    }
    let mut parsed: Vec<ParsedCard> =
        Vec::with_capacity(layout.cards.len().min(SC_MAX_CARDS_PER_MESH));
    let mut dir_counts = [0u32; 6];
    let mut max_front_z = [f32::NEG_INFINITY; 6];

    for card in layout.cards.iter().take(SC_MAX_CARDS_PER_MESH) {
        if !(card.width.is_finite()
            && card.width > 0.0
            && card.height.is_finite()
            && card.height > 0.0
            && card.depth.is_finite()
            && card.depth > 0.0)
        {
            continue;
        }
        if !card
            .origin
            .iter()
            .chain(card.u.iter())
            .chain(card.v.iter())
            .chain(card.n.iter())
            .all(|v| v.is_finite())
        {
            continue;
        }
        let u_len = dot3(card.u, card.u).sqrt();
        let v_len = dot3(card.v, card.v).sqrt();
        let n_len = dot3(card.n, card.n).sqrt();
        if u_len <= 1e-5 || v_len <= 1e-5 || n_len <= 1e-5 {
            continue;
        }
        let u = [card.u[0] / u_len, card.u[1] / u_len, card.u[2] / u_len];
        let v = [card.v[0] / v_len, card.v[1] / v_len, card.v[2] / v_len];
        let n = [card.n[0] / n_len, card.n[1] / n_len, card.n[2] / n_len];
        let dir_index = normal_to_card_dir_index(n);

        // `MeshCardProjection` spans `origin + s*width*u + t*height*v - d*depth*n` for s,t,d in [0,1].
        let center = [
            card.origin[0] + 0.5 * (u[0] * card.width + v[0] * card.height - n[0] * card.depth),
            card.origin[1] + 0.5 * (u[1] * card.width + v[1] * card.height - n[1] * card.depth),
            card.origin[2] + 0.5 * (u[2] * card.width + v[2] * card.height - n[2] * card.depth),
        ];
        let half = [
            0.5 * (u[0].abs() * card.width + v[0].abs() * card.height + n[0].abs() * card.depth),
            0.5 * (u[1].abs() * card.width + v[1].abs() * card.height + n[1].abs() * card.depth),
            0.5 * (u[2].abs() * card.width + v[2].abs() * card.height + n[2].abs() * card.depth),
        ];
        let local_min = [
            center[0] - half[0],
            center[1] - half[1],
            center[2] - half[2],
        ];
        let local_max = [
            center[0] + half[0],
            center[1] + half[1],
            center[2] + half[2],
        ];
        let frame = &CARD_AXIS_FRAMES[dir_index as usize];
        let front_z = dot3(center, frame.axis_z) + 0.5 * card.depth;
        let d = dir_index as usize;
        dir_counts[d] += 1;
        if front_z > max_front_z[d] {
            max_front_z[d] = front_z;
        }
        parsed.push(ParsedCard {
            dir_index,
            explicit_split: card.is_split_layer,
            front_z,
            local_min,
            local_max,
        });
    }

    if parsed.is_empty() {
        return None;
    }

    let cards = parsed
        .into_iter()
        .map(|p| {
            let d = p.dir_index as usize;
            let is_split_layer = p
                .explicit_split
                .unwrap_or(dir_counts[d] > 1 && p.front_z < max_front_z[d] - 1e-3);
            CardTemplateEntry {
                dir_index: p.dir_index,
                is_split_layer,
                local_min: p.local_min,
                local_max: p.local_max,
            }
        })
        .collect();

    Some(MeshCardBuildTemplate {
        local_bounds: (bmin, bmax),
        has_geometry: true,
        mostly_two_sided: layout.mostly_two_sided,
        cards,
    })
}

/// UE 5.9.0 `MeshCardRepresentation::SetCardsFromBounds` (`MeshCardRepresentation.cpp:151-189`):
/// emits 6 clean axis-aligned bounding-box cards covering `(local_min, local_max)`.
pub fn build_cards_from_bounds(local_min: [f32; 3], local_max: [f32; 3]) -> Vec<CardTemplateEntry> {
    CARD_AXIS_FRAMES
        .iter()
        .map(|frame| CardTemplateEntry {
            dir_index: frame.dir_index as u8,
            is_split_layer: false,
            local_min,
            local_max,
        })
        .collect()
}

/// UE 5.9.0 `LumenMeshCards::GetCardMinSurfaceArea` (`LumenMeshCards.cpp:129-134`), in `m^2`:
/// `0.10m * 0.10m = 0.01 m^2` for standard surfaces, relaxed by `0.2x` (`0.002 m^2`) for emissive.
#[inline]
pub fn card_min_surface_area_m2(is_emissive_light_source: bool) -> f32 {
    let base = SC_MESH_CARDS_MIN_SIZE_M * SC_MESH_CARDS_MIN_SIZE_M;
    if is_emissive_light_source {
        base * SC_MESH_CARDS_EMISSIVE_AREA_SCALE
    } else {
        base
    }
}

/// UE 5.9.0 `MeshCardCullTest` (`LumenMeshCards.cpp:880-895`): returns `true` when the card's
/// projected world-space face area exceeds `card_min_surface_area_m2(is_emissive_light_source)`.
#[inline]
pub fn card_passes_min_size_cull(
    local_min: [f32; 3],
    local_max: [f32; 3],
    dir_index: u8,
    world_scale: [f32; 3],
    is_emissive_light_source: bool,
) -> bool {
    let frame = &CARD_AXIS_FRAMES[(dir_index as usize).min(5)];
    let scaled_size = [
        (local_max[0] - local_min[0]).abs() * world_scale[0].abs(),
        (local_max[1] - local_min[1]).abs() * world_scale[1].abs(),
        (local_max[2] - local_min[2]).abs() * world_scale[2].abs(),
    ];
    let card_size = shuffle_card_axes_abs(scaled_size, frame.packed_axes);
    let face_area = card_size[0] * card_size[1];
    face_area > card_min_surface_area_m2(is_emissive_light_source)
}

/// UE 5.9.0 extent-adaptive voxel grid dimensions (`MeshCardRepresentationUtilities.cpp:544-565`).
/// Targets `SC_TARGET_VOXEL_SIZE_M` (`0.20m`) voxels up to `SC_MAX_VOXEL_GRID_DIM` (`32x32x32`).
/// Returns `([vx, vy, vz], voxel_size_m)`.
pub fn compute_adaptive_voxel_grid(local_min: [f32; 3], local_max: [f32; 3]) -> ([usize; 3], f32) {
    let size = [
        (local_max[0] - local_min[0]).abs(),
        (local_max[1] - local_min[1]).abs(),
        (local_max[2] - local_min[2]).abs(),
    ];
    let max_extent = size[0].max(size[1]).max(size[2]);
    if max_extent <= 1e-4 || !max_extent.is_finite() {
        return ([1, 1, 1], SC_TARGET_VOXEL_SIZE_M);
    }
    let max_voxels_f = SC_MAX_VOXEL_GRID_DIM as f32;
    let max_size_in_voxels = (max_extent / SC_TARGET_VOXEL_SIZE_M + 0.5)
        .floor()
        .clamp(1.0, max_voxels_f);
    let voxel_size = SC_TARGET_VOXEL_SIZE_M.max(max_extent / max_size_in_voxels);
    let dims = [
        ((size[0] / voxel_size).round() as usize).clamp(1, SC_MAX_VOXEL_GRID_DIM),
        ((size[1] / voxel_size).round() as usize).clamp(1, SC_MAX_VOXEL_GRID_DIM),
        ((size[2] / voxel_size).round() as usize).clamp(1, SC_MAX_VOXEL_GRID_DIM),
    ];
    (dims, voxel_size)
}

#[derive(Clone, Debug)]
struct DirCluster {
    dir_index: u8,
    is_split_layer: bool,
    area: f32,
    weighted_area: f32,
    local_min: [f32; 3],
    local_max: [f32; 3],
    uv_mask: [u64; UV_MASK_WORDS],
    d_min: u8,
    d_max: u8,
    /// Per-(u,v) minimum occupied depth slice inside this cluster (`255` = unoccupied).
    uv_front_d: Vec<u8>,
}

impl DirCluster {
    fn new(dir_index: u8, is_split_layer: bool, grid_uv: usize) -> Self {
        Self {
            dir_index,
            is_split_layer,
            area: 0.0,
            weighted_area: 0.0,
            local_min: [f32::INFINITY; 3],
            local_max: [f32::NEG_INFINITY; 3],
            uv_mask: [0u64; UV_MASK_WORDS],
            d_min: u8::MAX,
            d_max: 0,
            uv_front_d: vec![u8::MAX; grid_uv],
        }
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    fn add_cell(
        &mut self,
        u: usize,
        v: usize,
        d: usize,
        grid_u: usize,
        area: f32,
        weighted_area: f32,
        mn: [f32; 3],
        mx: [f32; 3],
    ) {
        self.area += area;
        self.weighted_area += weighted_area;
        for a in 0..3 {
            if mn[a] < self.local_min[a] {
                self.local_min[a] = mn[a];
            }
            if mx[a] > self.local_max[a] {
                self.local_max[a] = mx[a];
            }
        }
        let uv = u + v * grid_u;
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
        for i in 0..UV_MASK_WORDS {
            inter += (self.uv_mask[i] & other.uv_mask[i]).count_ones();
            cnt_a += self.uv_mask[i].count_ones();
            cnt_b += other.uv_mask[i].count_ones();
        }
        let min_cnt = cnt_a.min(cnt_b).max(1);
        inter as f32 / min_cnt as f32
    }

    fn merge_from(&mut self, other: &Self) {
        self.area += other.area;
        self.weighted_area += other.weighted_area;
        for a in 0..3 {
            if other.local_min[a] < self.local_min[a] {
                self.local_min[a] = other.local_min[a];
            }
            if other.local_max[a] > self.local_max[a] {
                self.local_max[a] = other.local_max[a];
            }
        }
        for i in 0..UV_MASK_WORDS {
            self.uv_mask[i] |= other.uv_mask[i];
        }
        self.d_min = self.d_min.min(other.d_min);
        self.d_max = self.d_max.max(other.d_max);
        let n = self.uv_front_d.len().min(other.uv_front_d.len());
        for uv in 0..n {
            if other.uv_front_d[uv] < self.uv_front_d[uv] {
                self.uv_front_d[uv] = other.uv_front_d[uv];
            }
        }
    }
}

/// Reusable workspace for adaptive card building (allocated once per hydration batch; dirty-list
/// reset keeps per-mesh work strictly O(occupied voxels)).
pub struct CardBuildScratch {
    area: Vec<f32>,
    weighted_area: Vec<f32>,
    min_pos: Vec<[f32; 3]>,
    max_pos: Vec<[f32; 3]>,
    layer: Vec<u8>,
    visited: Vec<u8>,
    dirty_cells: Vec<u16>,
    col_depth_mask: [u32; MAX_GRID_UV],
    bfs_queue: Vec<u16>,
    tri_cache: Vec<([f32; 3], [f32; 3], [f32; 3], [f32; 3], f32)>,
    /// Compact 4 KiB 3D occupancy bitset for hemisphere visibility interior-face culling.
    occ_bits: [u64; OCC_WORDS],
    /// Per-voxel area-weighted outward surface normal for back-face hit detection.
    occ_normal: Vec<[f32; 3]>,
    occ_dirty_voxels: Vec<u16>,
    hemi_dirs: [[f32; 3]; NUM_HEMISPHERE_RAYS],
}

impl Default for CardBuildScratch {
    fn default() -> Self {
        Self::new()
    }
}

fn generate_stratified_hemisphere_dirs() -> [[f32; 3]; NUM_HEMISPHERE_RAYS] {
    // 4 elevation strata x 8 azimuth strata = 32 uniform hemisphere directions (+Z up).
    let mut dirs = [[0.0f32; 3]; NUM_HEMISPHERE_RAYS];
    let rings = 4usize;
    let sectors = 8usize;
    let mut idx = 0usize;
    for r in 0..rings {
        let cos_theta = (r as f32 + 0.5) / (rings as f32);
        let sin_theta = (1.0 - cos_theta * cos_theta).max(0.0).sqrt();
        for s in 0..sectors {
            let jitter = (r as f32) * 0.25;
            let phi = ((s as f32 + 0.5 + jitter) / (sectors as f32)) * std::f32::consts::TAU;
            let (sp, cp) = phi.sin_cos();
            dirs[idx] = [sin_theta * cp, sin_theta * sp, cos_theta];
            idx += 1;
        }
    }
    dirs
}

impl CardBuildScratch {
    pub fn new() -> Self {
        Self {
            area: vec![0.0; MAX_GRID_TOTAL],
            weighted_area: vec![0.0; MAX_GRID_TOTAL],
            min_pos: vec![[f32::INFINITY; 3]; MAX_GRID_TOTAL],
            max_pos: vec![[f32::NEG_INFINITY; 3]; MAX_GRID_TOTAL],
            layer: vec![0u8; MAX_GRID_TOTAL],
            visited: vec![0u8; MAX_GRID_TOTAL],
            dirty_cells: Vec::with_capacity(2048),
            col_depth_mask: [0u32; MAX_GRID_UV],
            bfs_queue: Vec::with_capacity(2048),
            tri_cache: Vec::new(),
            occ_bits: [0u64; OCC_WORDS],
            occ_normal: vec![[0.0; 3]; MAX_GRID_TOTAL],
            occ_dirty_voxels: Vec::with_capacity(2048),
            hemi_dirs: generate_stratified_hemisphere_dirs(),
        }
    }

    fn reset_grid(&mut self, grid_uv: usize) {
        for &cell_idx in &self.dirty_cells {
            let i = cell_idx as usize;
            self.area[i] = 0.0;
            self.weighted_area[i] = 0.0;
            self.min_pos[i] = [f32::INFINITY; 3];
            self.max_pos[i] = [f32::NEG_INFINITY; 3];
            self.layer[i] = 0;
            self.visited[i] = 0;
        }
        self.dirty_cells.clear();
        self.col_depth_mask[..grid_uv.min(MAX_GRID_UV)].fill(0);
    }

    fn reset_occ_grid(&mut self) {
        for &vidx in &self.occ_dirty_voxels {
            let i = vidx as usize;
            self.occ_bits[i >> 6] &= !(1u64 << (i & 63));
            self.occ_normal[i] = [0.0; 3];
        }
        self.occ_dirty_voxels.clear();
    }

    #[inline]
    fn stamp_occ_voxel(&mut self, ix: usize, iy: usize, iz: usize, dims: [usize; 3], wn: [f32; 3]) {
        let idx = ix + (iy + iz * dims[1]) * dims[0];
        let word = idx >> 6;
        let bit = 1u64 << (idx & 63);
        if (self.occ_bits[word] & bit) == 0 {
            self.occ_bits[word] |= bit;
            self.occ_dirty_voxels.push(idx as u16);
        }
        let n = &mut self.occ_normal[idx];
        n[0] += wn[0];
        n[1] += wn[1];
        n[2] += wn[2];
    }

    #[inline]
    fn occ_is_set(&self, ix: usize, iy: usize, iz: usize, dims: [usize; 3]) -> Option<usize> {
        let idx = ix + (iy + iz * dims[1]) * dims[0];
        if (self.occ_bits[idx >> 6] & (1u64 << (idx & 63))) != 0 {
            Some(idx)
        } else {
            None
        }
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    fn stamp_cell(
        &mut self,
        u: usize,
        v: usize,
        d: usize,
        grid_u: usize,
        grid_d: usize,
        w_area: f32,
        mn: [f32; 3],
        mx: [f32; 3],
    ) {
        let uv = u + v * grid_u;
        let idx = uv * grid_d + d;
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

/// Frisvad orthonormal tangent basis matching UE 5.9.0 `GetTangentBasisFrisvad`.
#[inline]
fn tangent_basis_frisvad(n: [f32; 3]) -> ([f32; 3], [f32; 3]) {
    if n[2] < -0.999999 {
        ([0.0, -1.0, 0.0], [-1.0, 0.0, 0.0])
    } else {
        let a = 1.0 / (1.0 + n[2]);
        let b = -n[0] * n[1] * a;
        (
            [1.0 - n[0] * n[0] * a, b, -n[0]],
            [b, 1.0 - n[1] * n[1] * a, -n[1]],
        )
    }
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

/// Conservatively rasterizes all triangles in `scratch.tri_cache` into the compact 3D voxel
/// occupancy + outward-normal grid so closed shells are watertight for hemisphere visibility rays.
fn build_3d_occupancy_grid(
    scratch: &mut CardBuildScratch,
    bmin: [f32; 3],
    inv_cell: [f32; 3],
    dims: [usize; 3],
) {
    scratch.reset_occ_grid();
    let tri_count = scratch.tri_cache.len();
    for ti in 0..tri_count {
        let (p0, p1, p2, un, tri_area) = scratch.tri_cache[ti];
        let q0 = [
            (p0[0] - bmin[0]) * inv_cell[0],
            (p0[1] - bmin[1]) * inv_cell[1],
            (p0[2] - bmin[2]) * inv_cell[2],
        ];
        let q1 = [
            (p1[0] - bmin[0]) * inv_cell[0],
            (p1[1] - bmin[1]) * inv_cell[1],
            (p1[2] - bmin[2]) * inv_cell[2],
        ];
        let q2 = [
            (p2[0] - bmin[0]) * inv_cell[0],
            (p2[1] - bmin[1]) * inv_cell[1],
            (p2[2] - bmin[2]) * inv_cell[2],
        ];
        let wn = [un[0] * tri_area, un[1] * tri_area, un[2] * tri_area];

        // Choose dominant normal axis for 2D conservative projection.
        let ax = un[0].abs();
        let ay = un[1].abs();
        let az = un[2].abs();
        let (dom, au, av) = if ax >= ay && ax >= az {
            (0usize, 1usize, 2usize)
        } else if ay >= az {
            (1usize, 0usize, 2usize)
        } else {
            (2usize, 0usize, 1usize)
        };

        let clamp_idx = |val: f32, d: usize| -> usize {
            (val.floor() as isize).clamp(0, d as isize - 1) as usize
        };
        let u_min = clamp_idx(q0[au].min(q1[au]).min(q2[au]), dims[au]);
        let u_max = clamp_idx(q0[au].max(q1[au]).max(q2[au]), dims[au]);
        let v_min = clamp_idx(q0[av].min(q1[av]).min(q2[av]), dims[av]);
        let v_max = clamp_idx(q0[av].max(q1[av]).max(q2[av]), dims[av]);

        if u_min == u_max && v_min == v_max {
            let mut c = [0usize; 3];
            c[au] = u_min;
            c[av] = v_min;
            c[dom] = clamp_idx((q0[dom] + q1[dom] + q2[dom]) * (1.0 / 3.0), dims[dom]);
            scratch.stamp_occ_voxel(c[0], c[1], c[2], dims, wn);
            continue;
        }

        let e01_u = q1[au] - q0[au];
        let e01_v = q1[av] - q0[av];
        let e02_u = q2[au] - q0[au];
        let e02_v = q2[av] - q0[av];
        let det = e01_u * e02_v - e01_v * e02_u;
        let inv_det = if det.abs() > 1e-8 { 1.0 / det } else { 0.0 };
        let span = ((u_max - u_min + 1) * (v_max - v_min + 1)) as f32;
        let cell_wn = [wn[0] / span, wn[1] / span, wn[2] / span];
        let mut stamped = false;

        for iv in v_min..=v_max {
            let vc = iv as f32 + 0.5;
            for iu in u_min..=u_max {
                let uc = iu as f32 + 0.5;
                let (b1, b2) = if inv_det != 0.0 {
                    let du = uc - q0[au];
                    let dv = vc - q0[av];
                    let w1 = (du * e02_v - dv * e02_u) * inv_det;
                    let w2 = (e01_u * dv - e01_v * du) * inv_det;
                    if w1 < -0.2 || w2 < -0.2 || (w1 + w2) > 1.2 {
                        continue;
                    }
                    let c1 = w1.clamp(0.0, 1.0);
                    let c2 = w2.clamp(0.0, 1.0 - c1);
                    (c1, c2)
                } else {
                    (1.0 / 3.0, 1.0 / 3.0)
                };
                let b0 = 1.0 - b1 - b2;
                let qd = b0 * q0[dom] + b1 * q1[dom] + b2 * q2[dom];
                let mut c = [0usize; 3];
                c[au] = iu;
                c[av] = iv;
                c[dom] = clamp_idx(qd, dims[dom]);
                scratch.stamp_occ_voxel(c[0], c[1], c[2], dims, cell_wn);
                stamped = true;
            }
        }
        if !stamped {
            for q in [q0, q1, q2] {
                scratch.stamp_occ_voxel(
                    clamp_idx(q[0], dims[0]),
                    clamp_idx(q[1], dims[1]),
                    clamp_idx(q[2], dims[2]),
                    dims,
                    cell_wn,
                );
            }
        }
    }
}

/// Evaluates UE 5.9.0 `ComputeSurfelVisibility` (`MeshCardRepresentationUtilities.cpp:259-345`)
/// via a fast 3D DDA traversal across 32 stratified hemisphere directions over the compact voxel
/// occupancy bitset.
///
/// Returns `(valid, visibility)` where `valid == false` discards trapped interior surfels
/// (`NumHits > 0.8 * N && NumBackFaceHits > 0.2 * N`) and `visibility in [0.0, 1.0]` weights
/// retained surfels by `Coverage * (Visibility + 1.0)`.
fn compute_surfel_visibility(
    scratch: &CardBuildScratch,
    surface_pos: [f32; 3],
    surfel_normal: [f32; 3],
    bmin: [f32; 3],
    inv_cell: [f32; 3],
    dims: [usize; 3],
) -> (bool, f32) {
    if dims[0] <= 2 && dims[1] <= 2 && dims[2] <= 2 {
        return (true, 1.0);
    }
    let org_vox = [
        (surface_pos[0] - bmin[0]) * inv_cell[0],
        (surface_pos[1] - bmin[1]) * inv_cell[1],
        (surface_pos[2] - bmin[2]) * inv_cell[2],
    ];
    let self_vox = [
        (org_vox[0].floor() as isize).clamp(0, dims[0] as isize - 1),
        (org_vox[1].floor() as isize).clamp(0, dims[1] as isize - 1),
        (org_vox[2].floor() as isize).clamp(0, dims[2] as isize - 1),
    ];
    // Step slightly past the surfel's own voxel plane along the surface normal so flat exterior
    // faces never self-intersect on grazing hemisphere rays.
    let start_vox = [
        org_vox[0] + surfel_normal[0] * 1.05,
        org_vox[1] + surfel_normal[1] * 1.05,
        org_vox[2] + surfel_normal[2] * 1.05,
    ];
    let dim_i = [dims[0] as isize, dims[1] as isize, dims[2] as isize];
    let (tb_x, tb_y) = tangent_basis_frisvad(surfel_normal);
    let max_steps = dims[0] + dims[1] + dims[2] + 2;

    let mut num_hits = 0u32;
    let mut num_back_face_hits = 0u32;

    for hdir in &scratch.hemi_dirs {
        let ray_dir = [
            tb_x[0] * hdir[0] + tb_y[0] * hdir[1] + surfel_normal[0] * hdir[2],
            tb_x[1] * hdir[0] + tb_y[1] * hdir[1] + surfel_normal[1] * hdir[2],
            tb_x[2] * hdir[0] + tb_y[2] * hdir[1] + surfel_normal[2] * hdir[2],
        ];
        // Map ray direction into voxel space so DDA steps correspond to true local-space rays.
        let rdv_raw = [
            ray_dir[0] * inv_cell[0],
            ray_dir[1] * inv_cell[1],
            ray_dir[2] * inv_cell[2],
        ];
        let rdv_len = dot3(rdv_raw, rdv_raw).sqrt();
        if rdv_len <= 1e-8 {
            continue;
        }
        let rdv = [rdv_raw[0] / rdv_len, rdv_raw[1] / rdv_len, rdv_raw[2] / rdv_len];

        // If the shifted origin is already outside the voxel AABB moving away, ray escapes cleanly.
        let mut ix = start_vox[0].floor() as isize;
        let mut iy = start_vox[1].floor() as isize;
        let mut iz = start_vox[2].floor() as isize;
        if ix < 0 || ix >= dim_i[0] || iy < 0 || iy >= dim_i[1] || iz < 0 || iz >= dim_i[2] {
            continue;
        }

        let mut step = [0isize; 3];
        let mut t_max = [f32::INFINITY; 3];
        let mut t_delta = [f32::INFINITY; 3];
        let cur = [ix, iy, iz];
        for a in 0..3 {
            if rdv[a] > 1e-6 {
                step[a] = 1;
                t_delta[a] = 1.0 / rdv[a];
                t_max[a] = ((cur[a] + 1) as f32 - start_vox[a]) * t_delta[a];
            } else if rdv[a] < -1e-6 {
                step[a] = -1;
                t_delta[a] = -1.0 / rdv[a];
                t_max[a] = (start_vox[a] - cur[a] as f32) * t_delta[a];
            }
        }

        for _ in 0..max_steps {
            if ix < 0 || ix >= dim_i[0] || iy < 0 || iy >= dim_i[1] || iz < 0 || iz >= dim_i[2] {
                break;
            }
            if [ix, iy, iz] != self_vox {
                if let Some(vidx) =
                    scratch.occ_is_set(ix as usize, iy as usize, iz as usize, dims)
                {
                    num_hits += 1;
                    let hit_n = scratch.occ_normal[vidx];
                    if dot3(ray_dir, hit_n) > 0.0 {
                        num_back_face_hits += 1;
                    }
                    break;
                }
            }
            if t_max[0] <= t_max[1] && t_max[0] <= t_max[2] {
                ix += step[0];
                t_max[0] += t_delta[0];
            } else if t_max[1] <= t_max[2] {
                iy += step[1];
                t_max[1] += t_delta[1];
            } else {
                iz += step[2];
                t_max[2] += t_delta[2];
            }
        }
    }

    let n = NUM_HEMISPHERE_RAYS as f32;
    let inside_geometry = (num_hits as f32) > SURFEL_VIS_MIN_HIT_FRACTION * n
        && (num_back_face_hits as f32) > SURFEL_VIS_MIN_BACKFACE_FRACTION * n;
    let visibility = ((NUM_HEMISPHERE_RAYS as u32).saturating_sub(num_hits) as f32) / n;
    (!inside_geometry, visibility)
}

/// Checks whether merging `a` and `b` preserves the Reverse-Z ortho near-plane non-occlusion
/// invariant: no occupied cell in `col_depth_mask` at any `(u, v)` of `a` or `b` may lie
/// strictly in front of that cluster's surface while remaining behind `merged_d_min`.
fn can_merge_without_occlusion(
    a: &DirCluster,
    b: &DirCluster,
    col_depth_mask: &[u32],
    grid_uv: usize,
    grid_d: usize,
) -> bool {
    if a.uv_overlap_ratio(b) > 0.05 {
        return false;
    }
    let merged_d_min = a.d_min.min(b.d_min);
    let merged_d_max = a.d_max.max(b.d_max);
    // Avoid merging clusters across vast depth spans that would swallow unrelated interior space.
    if (merged_d_max - merged_d_min) > ((grid_d as u8 / 2).max(1)) && a.is_split_layer {
        return false;
    }
    for (uv, &col_mask) in col_depth_mask.iter().enumerate().take(grid_uv) {
        let front_d = a.uv_front_d[uv].min(b.uv_front_d[uv]);
        if front_d == u8::MAX || front_d <= merged_d_min {
            continue;
        }
        // Check if any occupied slice exists in [merged_d_min, front_d - 1] at this (u, v) column.
        let mask_below_front = (1u32 << front_d) - 1;
        let mask_below_min = (1u32 << merged_d_min) - 1;
        let in_slab_in_front = col_mask & (mask_below_front & !mask_below_min);
        if in_slab_in_front != 0 {
            return false;
        }
    }
    true
}

/// Maps 3D voxel dimensions `[vx, vy, vz]` into per-direction `(grid_u, grid_v, grid_d)`.
#[inline]
fn direction_grid_dims(dims: [usize; 3], dir_idx: usize) -> (usize, usize, usize) {
    match dir_idx / 2 {
        // ±X: X_card = ±Z, Y_card = +Y, Z_card = ±X
        0 => (dims[2], dims[1], dims[0]),
        // ±Y: X_card = +X, Y_card = ±Z, Z_card = ±Y
        1 => (dims[0], dims[2], dims[1]),
        // ±Z: X_card = ±X, Y_card = +Y, Z_card = ±Z
        _ => (dims[0], dims[1], dims[2]),
    }
}

/// Builds per-direction candidate clusters from the triangles cached in `scratch.tri_cache`,
/// applying hemisphere visibility interior-face culling and adaptive voxel resolution.
#[allow(clippy::too_many_arguments)]
fn build_direction_clusters(
    scratch: &mut CardBuildScratch,
    dir_idx: usize,
    bmin: [f32; 3],
    box_center: [f32; 3],
    box_extent: [f32; 3],
    inv_cell: [f32; 3],
    dims: [usize; 3],
) -> (f32, Vec<DirCluster>) {
    let (grid_u, grid_v, grid_d) = direction_grid_dims(dims, dir_idx);
    let grid_uv = grid_u * grid_v;
    scratch.reset_grid(grid_uv);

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

        let u_min = coord_to_cell(q0[0].min(q1[0]).min(q2[0]), grid_u);
        let u_max = coord_to_cell(q0[0].max(q1[0]).max(q2[0]), grid_u);
        let v_min = coord_to_cell(q0[1].min(q1[1]).min(q2[1]), grid_v);
        let v_max = coord_to_cell(q0[1].max(q1[1]).max(q2[1]), grid_v);

        if u_min == u_max && v_min == v_max {
            let d = coord_to_cell((q0[2] + q1[2] + q2[2]) * (1.0 / 3.0), grid_d);
            scratch.stamp_cell(u_min, v_min, d, grid_u, grid_d, w_area, tri_mn, tri_mx);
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
            let centroid_d = coord_to_cell((q0[2] + q1[2] + q2[2]) * (1.0 / 3.0), grid_d);
            let mut stamped_any = false;

            for v in v_min..=v_max {
                let vc = (v as f32 + 0.5) / grid_v as f32;
                for u in u_min..=u_max {
                    let uc = (u as f32 + 0.5) / grid_u as f32;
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
                    let d = coord_to_cell(d_val, grid_d);
                    let pt = [
                        b0 * p0[0] + b1 * p1[0] + b2 * p2[0],
                        b0 * p0[1] + b1 * p1[1] + b2 * p2[1],
                        b0 * p0[2] + b1 * p1[2] + b2 * p2[2],
                    ];
                    scratch.stamp_cell(u, v, d, grid_u, grid_d, per_cell_area, pt, pt);
                    stamped_any = true;
                }
            }
            if !stamped_any {
                let u_c = (u_min + u_max) / 2;
                let v_c = (v_min + v_max) / 2;
                scratch.stamp_cell(u_c, v_c, centroid_d, grid_u, grid_d, w_area, tri_mn, tri_mx);
            }
        }
    }

    if dir_total_area <= 1e-8 || scratch.dirty_cells.is_empty() {
        return (0.0, Vec::new());
    }

    // UE 5.9.0 Hemisphere Visibility Interior-Face Culling (`ComputeSurfelVisibility`):
    // discard trapped interior surfels (NumHits > 0.8*N && NumBackFaceHits > 0.2*N),
    // weight surviving surfels by `area * (visibility + 1.0)`, and rebuild `col_depth_mask`
    // and tight bounds from surviving exterior/valid surfels only.
    scratch.col_depth_mask[..grid_uv].fill(0);
    let mut valid_total_area = 0.0f32;
    let mut valid_weighted_area = 0.0f32;
    let mut valid_min = [f32::INFINITY; 3];
    let mut valid_max = [f32::NEG_INFINITY; 3];
    let dirty_len = scratch.dirty_cells.len();
    for di in 0..dirty_len {
        let idx = scratch.dirty_cells[di] as usize;
        let cell_area = scratch.area[idx];
        if cell_area <= 0.0 {
            continue;
        }
        let mn = scratch.min_pos[idx];
        let mx = scratch.max_pos[idx];
        let surf_pos = [
            0.5 * (mn[0] + mx[0]),
            0.5 * (mn[1] + mx[1]),
            0.5 * (mn[2] + mx[2]),
        ];
        let (valid, visibility) =
            compute_surfel_visibility(scratch, surf_pos, dir_n, bmin, inv_cell, dims);
        if !valid {
            scratch.area[idx] = 0.0;
            scratch.weighted_area[idx] = 0.0;
            continue;
        }
        let w_cov = cell_area * (visibility + 1.0);
        scratch.weighted_area[idx] = w_cov;
        valid_total_area += cell_area;
        valid_weighted_area += w_cov;
        for a in 0..3 {
            if mn[a] < valid_min[a] {
                valid_min[a] = mn[a];
            }
            if mx[a] > valid_max[a] {
                valid_max[a] = mx[a];
            }
        }
        let uv = idx / grid_d;
        let d = idx % grid_d;
        scratch.col_depth_mask[uv] |= 1u32 << d;
    }

    if valid_total_area <= 1e-8 {
        return (0.0, Vec::new());
    }

    // Peel depth layers per (u, v) column and measure total occluded area.
    let min_gap_slices = if grid_d >= 16 { 2usize } else { 1usize };
    let mut occluded_area = 0.0f32;
    let mut max_layer = 0u8;
    for uv in 0..grid_uv {
        let mask = scratch.col_depth_mask[uv];
        if mask == 0 {
            continue;
        }
        let mut cur_layer = 0u8;
        let mut gap_slices = 0usize;
        let mut seen_any = false;
        let base = uv * grid_d;
        for d in 0..grid_d {
            if (mask & (1u32 << d)) != 0 {
                if seen_any && gap_slices >= min_gap_slices {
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
    if max_layer == 0 || occluded_area < valid_total_area * MIN_OCCLUDED_AREA_RATIO {
        let mut single = DirCluster::new(dir_idx as u8, false, 0);
        single.area = valid_total_area;
        single.weighted_area = valid_weighted_area;
        single.local_min = valid_min;
        single.local_max = valid_max;
        single.d_min = 0;
        single.d_max = (grid_d - 1) as u8;
        return (valid_total_area, vec![single]);
    }

    // Extract connected components per depth layer using reusable BFS queue.
    let mut raw_clusters: Vec<(u8, DirCluster)> = Vec::new();
    for di in 0..dirty_len {
        let start_idx = scratch.dirty_cells[di] as usize;
        if scratch.visited[start_idx] != 0 || scratch.area[start_idx] <= 0.0 {
            continue;
        }
        let seed_layer = scratch.layer[start_idx];
        let mut cluster = DirCluster::new(dir_idx as u8, seed_layer > 0, grid_uv);
        scratch.visited[start_idx] = 1;
        scratch.bfs_queue.clear();
        scratch.bfs_queue.push(start_idx as u16);

        let mut head = 0usize;
        while head < scratch.bfs_queue.len() {
            let cur = scratch.bfs_queue[head] as usize;
            head += 1;
            let uv = cur / grid_d;
            let d = cur % grid_d;
            let u = uv % grid_u;
            let v = uv / grid_u;
            cluster.add_cell(
                u,
                v,
                d,
                grid_u,
                scratch.area[cur],
                scratch.weighted_area[cur],
                scratch.min_pos[cur],
                scratch.max_pos[cur],
            );

            let u0 = u.saturating_sub(1);
            let u1 = (u + 1).min(grid_u - 1);
            let v0 = v.saturating_sub(1);
            let v1 = (v + 1).min(grid_v - 1);
            let d0 = d.saturating_sub(2);
            let d1 = (d + 2).min(grid_d - 1);
            for nv in v0..=v1 {
                for nu in u0..=u1 {
                    let nbase = (nu + nv * grid_u) * grid_d;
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

    // Greedily merge non-occluding interior clusters (highest weighted coverage first) under the
    // exact Reverse-Z ortho near-plane clipping invariant.
    interior.sort_unstable_by(|a, b| b.weighted_area.total_cmp(&a.weighted_area));
    let mut merged_interior: Vec<DirCluster> = Vec::new();
    for cand in interior {
        let mut merged_into = false;
        for existing in &mut merged_interior {
            if can_merge_without_occlusion(
                existing,
                &cand,
                &scratch.col_depth_mask[..grid_uv],
                grid_uv,
                grid_d,
            ) {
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
    (valid_total_area, out)
}

/// Builds one adaptive `MeshCardBuildTemplate` for a single triangle range (submesh or full mesh).
#[allow(clippy::too_many_arguments)]
fn build_single_range_template(
    scratch: &mut CardBuildScratch,
    vb_slice: &[u8],
    vertex_count: u32,
    pos_offset: usize,
    pos_stride: usize,
    indices: Option<&[u32]>,
    submesh: Option<&SubmeshRange>,
    mostly_two_sided: bool,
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
            mostly_two_sided: false,
            cards: Vec::new(),
        };
    }

    // UE 5.9.0 `MeshCardRepresentationUtilities.cpp:912`: two-sided foliage / mostly-two-sided
    // meshes revert to 6 clean bounding-box projection cards (`SetCardsFromBounds`) instead of
    // depth-peeling noisy interior leaf clusters.
    if mostly_two_sided {
        return MeshCardBuildTemplate {
            local_bounds: (bmin, bmax),
            has_geometry: true,
            mostly_two_sided: true,
            cards: build_cards_from_bounds(bmin, bmax),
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

    // Build shared 3D occupancy + outward-normal grid once per submesh for hemisphere visibility.
    let (dims, _voxel_size) = compute_adaptive_voxel_grid(bmin, bmax);
    let inv_cell = [
        (dims[0] as f32) / (bmax[0] - bmin[0]).abs().max(1e-4),
        (dims[1] as f32) / (bmax[1] - bmin[1]).abs().max(1e-4),
        (dims[2] as f32) / (bmax[2] - bmin[2]).abs().max(1e-4),
    ];
    build_3d_occupancy_grid(scratch, bmin, inv_cell, dims);

    let mut dir_totals = [0.0f32; 6];
    let mut dir_covered = [0.0f32; 6];
    let mut selected: Vec<CardTemplateEntry> = Vec::with_capacity(12);
    let mut extra_candidates: Vec<DirCluster> = Vec::new();

    for d in 0..6 {
        let (total_a, mut clusters) =
            build_direction_clusters(scratch, d, bmin, box_center, box_extent, inv_cell, dims);
        dir_totals[d] = total_a;
        if clusters.is_empty() {
            continue;
        }
        // Guarantee the primary exterior cluster for each populated direction first.
        clusters.sort_unstable_by(|a, b| {
            a.is_split_layer
                .cmp(&b.is_split_layer)
                .then_with(|| b.weighted_area.total_cmp(&a.weighted_area))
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

    // Adaptively add occluded interior depth-layer cards in descending weighted-coverage order
    // (`Coverage * (Visibility + 1.0)`) until each direction reaches >= 97% coverage, marginal
    // clusters fall below 1.2% of directional area, or the 32-card hardware ceiling is reached.
    extra_candidates.sort_unstable_by(|a, b| b.weighted_area.total_cmp(&a.weighted_area));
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
        mostly_two_sided: false,
        cards: selected,
    }
}

/// Builds adaptive multi-card templates for every submesh of a mesh (or a single 1-element list
/// when `submeshes` is empty), reusing one `CardBuildScratch` across the entire batch.
/// When `mostly_two_sided` is true (e.g. foliage), emits 6 clean bounding-box cards per submesh.
#[allow(clippy::too_many_arguments)]
pub fn build_mesh_card_templates_with_options(
    scratch: &mut CardBuildScratch,
    vb_slice: &[u8],
    vertex_count: u32,
    pos_offset: u64,
    pos_stride: u64,
    indices: Option<&[u32]>,
    submeshes: &[SubmeshRange],
    mostly_two_sided: bool,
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
            mostly_two_sided,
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
            mostly_two_sided,
        ));
    }
    out
}

/// Builds adaptive multi-card templates for every submesh of a mesh (standard single-sided mode).
pub fn build_mesh_card_templates(
    scratch: &mut CardBuildScratch,
    vb_slice: &[u8],
    vertex_count: u32,
    pos_offset: u64,
    pos_stride: u64,
    indices: Option<&[u32]>,
    submeshes: &[SubmeshRange],
) -> Vec<MeshCardBuildTemplate> {
    build_mesh_card_templates_with_options(
        scratch,
        vb_slice,
        vertex_count,
        pos_offset,
        pos_stride,
        indices,
        submeshes,
        false,
    )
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

    #[test]
    fn cooked_card_layout_converts_axes_bounds_and_split_layers() {
        use crate::types::{NativeMeshCardBounds, NativeMeshCardLayout, NativeMeshCardProjection};

        // Construct a cooked MeshCardLayout matching `packages/geometry/src/mesh-card-layout.ts`
        // for a [-1, 1]^3 box plus one interior split card along +X.
        let layout = NativeMeshCardLayout {
            bounds: NativeMeshCardBounds {
                min: [-1.0, -1.0, -1.0],
                max: [1.0, 1.0, 1.0],
            },
            mostly_two_sided: false,
            cards: vec![
                // +X outer card: origin = [1, -1, 1], u=[0,1,0], v=[0,0,-1], n=[1,0,0], w=2,h=2,d=2
                NativeMeshCardProjection {
                    origin: [1.0, -1.0, 1.0],
                    u: [0.0, 1.0, 0.0],
                    v: [0.0, 0.0, -1.0],
                    n: [1.0, 0.0, 0.0],
                    width: 2.0,
                    height: 2.0,
                    depth: 2.0,
                    is_split_layer: None,
                },
                // +X interior split card: X in [-0.625, 0.0], Y in [-1, 1], Z in [-1, 1]
                NativeMeshCardProjection {
                    origin: [0.0, -1.0, 1.0],
                    u: [0.0, 1.0, 0.0],
                    v: [0.0, 0.0, -1.0],
                    n: [1.0, 0.0, 0.0],
                    width: 2.0,
                    height: 2.0,
                    depth: 0.625,
                    is_split_layer: None,
                },
                // -Z outer card: origin = [1, -1, -1], u=[-1,0,0], v=[0,1,0], n=[0,0,-1]
                NativeMeshCardProjection {
                    origin: [1.0, -1.0, -1.0],
                    u: [-1.0, 0.0, 0.0],
                    v: [0.0, 1.0, 0.0],
                    n: [0.0, 0.0, -1.0],
                    width: 2.0,
                    height: 2.0,
                    depth: 2.0,
                    is_split_layer: None,
                },
            ],
        };
        let tpl = build_cooked_card_template(&layout).expect("valid cooked layout");
        assert!(tpl.has_geometry);
        assert!(!tpl.mostly_two_sided);
        assert_eq!(tpl.local_bounds, ([-1.0, -1.0, -1.0], [1.0, 1.0, 1.0]));
        assert_eq!(tpl.cards.len(), 3);

        // Card 0: +X outer
        assert_eq!(tpl.cards[0].dir_index, 1);
        assert!(!tpl.cards[0].is_split_layer);
        assert_eq!(tpl.cards[0].local_min, [-1.0, -1.0, -1.0]);
        assert_eq!(tpl.cards[0].local_max, [1.0, 1.0, 1.0]);

        // Card 1: +X interior split layer
        assert_eq!(tpl.cards[1].dir_index, 1);
        assert!(tpl.cards[1].is_split_layer);
        assert_eq!(tpl.cards[1].local_min, [-0.625, -1.0, -1.0]);
        assert_eq!(tpl.cards[1].local_max, [0.0, 1.0, 1.0]);

        // Card 2: -Z outer
        assert_eq!(tpl.cards[2].dir_index, 4);
        assert!(!tpl.cards[2].is_split_layer);
        assert_eq!(tpl.cards[2].local_min, [-1.0, -1.0, -1.0]);
        assert_eq!(tpl.cards[2].local_max, [1.0, 1.0, 1.0]);

        // mostly_two_sided with empty cards emits 6 clean bounds cards.
        let two_sided = NativeMeshCardLayout {
            bounds: NativeMeshCardBounds {
                min: [-2.0, 0.0, -2.0],
                max: [2.0, 4.0, 2.0],
            },
            mostly_two_sided: true,
            cards: Vec::new(),
        };
        let ts_tpl = build_cooked_card_template(&two_sided).expect("mostly_two_sided layout");
        assert!(ts_tpl.mostly_two_sided);
        assert_eq!(ts_tpl.cards.len(), 6);

        // Invalid NaN bounds return None cleanly for fallback.
        let invalid = NativeMeshCardLayout {
            bounds: NativeMeshCardBounds {
                min: [f32::NAN, 0.0, 0.0],
                max: [1.0, 1.0, 1.0],
            },
            mostly_two_sided: false,
            cards: Vec::new(),
        };
        assert!(build_cooked_card_template(&invalid).is_none());
    }
}
