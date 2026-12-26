//! Unreal Engine 5.8.1-aligned Lumen Surface Cache Cards manager for `kernel-wgpu`.
//!
//! Owns:
//! - Deterministic 6-axis AABB `MeshCards` generation (`SetCardsFromBounds` semantics) with full
//!   32-bit `CardLookup[6]` bitmasks (`FLumenMeshCardsData` / `FLumenCardData` / `FLumenCardPageData`).
//! - UE-exact two-tier `SurfaceCacheAllocator` (`128x128` physical pages + `8..64` sub-page bin
//!   allocator + LRU eviction when full).
//! - UE-exact `VirtualPageSize = 127` interior `0.5 / 128` `CardUVRect` expansion and O(1) flattened
//!   `PageTableBuffer` (`[u32; 2]` per virtual page).
//! - Persistent `.rhitape` v7 traceable Surface Cache GPU buffers and 4 surface GBuffer atlases
//!   (`sc_depth: r16float`, `sc_albedo: rgba8unorm`, `sc_normal: rg8unorm`,
//!   `sc_emissive: rg11b10ufloat | rgba16float`).

use crate::executor::executor_types::{NativeMesh, SlotVec};
use crate::executor::{create_traceable_buffer, create_traceable_texture, FrameBatchState};
use crate::surface_cache_card_build::{
    build_cards_from_bounds, card_passes_min_size_cull, CardTemplateEntry, SC_MAX_CARDS_PER_MESH,
};
use forgeax_render_kernel_core::pso::{
    RENDER_STATE_CULL_BACK, RENDER_STATE_CULL_NONE, RENDER_STATE_DEPTH_GREATER,
    RENDER_STATE_DEPTH_WRITE, RENDER_STATE_FRONT_FACE_CW,
};
use forgeax_render_kernel_core::scene::{
    obj_flags_participate_in_rt, RetainedRenderScene, SubmeshRange, OBJ_FLAG_RAY_TRACING_FAR_FIELD,
    OBJ_FLAG_TRANSPARENT,
};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc,
};

pub const SC_DEFAULT_ATLAS_SIZE: u32 = 4096;
pub const SC_MIN_ATLAS_SIZE: u32 = 128;
pub const SC_MAX_ATLAS_SIZE: u32 = 4096;
pub const SC_PHYSICAL_PAGE_SIZE: u32 = 128;
pub const SC_VIRTUAL_PAGE_SIZE: u32 = 127;
pub const SC_MIN_CARD_RESOLUTION: u32 = 8;
/// UE 5.9.0 `r.LumenScene.SurfaceCache.CardMinResolution = 4` (`LumenSceneRendering.cpp:233`).
pub const SC_CARD_MIN_RESOLUTION: u32 = 4;
pub const SC_MIN_RES_LEVEL: u32 = 3; // 2^3 = 8
pub const SC_MAX_RES_LEVEL: u32 = 11; // 2^11 = 2048
pub const SC_SUB_ALLOC_RES_LEVEL: u32 = 7; // 2^7 = 128
pub const SC_CAPTURE_ATLAS_SIZE: u32 = 512;
/// UE 5.9.0 `GLumenSceneCardCapturesPerFrame = 300` (`LumenSceneRendering.cpp:108`).
pub const SC_DEFAULT_MAX_CAPTURES_PER_FRAME: u32 = 300;
/// UE 5.9.0 `Lumen::NumDistanceBuckets = 16` (`Lumen.h:57`).
pub const SC_NUM_DISTANCE_BUCKETS: usize = 16;
/// UE 5.9.0 `MaxFramesSinceLastUsed = 2` for locked-mip eviction (`LumenSceneRendering.cpp:1194`).
pub const SC_LOCKED_EVICT_MAX_FRAMES_SINCE_LAST_USED: u64 = 2;
/// UE 5.9.0 reallocation distance penalty `2500cm = 25m` (`LumenSceneRendering.cpp:1022`).
pub const SC_REALLOC_DISTANCE_PENALTY_M: f32 = 25.0;
/// UE 5.9.0 `FLumenSurfaceCacheFeedback` GPU feedback constants (`LumenSurfaceCacheFeedback.cpp`).
pub const SC_FEEDBACK_RAW_MAX_ELEMENTS: usize = 16384;
pub const SC_FEEDBACK_RAW_BYTES: u64 = ((2 + 2 * SC_FEEDBACK_RAW_MAX_ELEMENTS) * 4) as u64;
pub const SC_FEEDBACK_UNIQUE_ELEMENTS: usize = 1024;
pub const SC_FEEDBACK_COMPACTED_BYTES: u64 = ((1 + SC_FEEDBACK_UNIQUE_ELEMENTS) * 8) as u64;
pub const SC_FEEDBACK_MAX_READBACK_BUFFERS: usize = 4;
/// UE 5.9.0 `r.LumenScene.SurfaceCache.Feedback.MinPageHits = 16`.
pub const SC_FEEDBACK_MIN_PAGE_HITS: u32 = 16;
/// UE 5.9.0 `r.LumenScene.SurfaceCache.Feedback.NumFramesToKeepUnusedPages = 256` (`MaxFramesSinceLastUsed = 256`).
pub const SC_HIRES_EVICT_MAX_FRAMES_SINCE_LAST_USED: u64 = 256;
pub const SC_INVALID_MESH_CARDS: u32 = 0xFFFF_FFFF;

// UE 5.8.1 cm -> ForgeaX meter conversions (1 m = 100 cm).
pub const SC_CARD_Z_OFFSET_M: f32 = 0.05;
pub const SC_CARD_SPLIT_Z_OFFSET_M: f32 = 0.025;
pub const SC_CARD_MIN_EXTENT_M: f32 = 0.01;
pub const SC_CARD_MAX_RES_TEXELS: u32 = 512;
pub const SC_TEXEL_DENSITY_SCALE: f32 = 100.0;
pub const SC_MAX_TEXEL_DENSITY_PER_M: f32 = 20.0;
pub const SC_MIN_VIEWER_DIST_M: f32 = 1.0;
pub const SC_CARD_MAX_DIST_M: f32 = 200.0;
/// UE 5.9.0 `LUMEN_MAX_VIEWS = 4` (`Lumen.h` / `LumenSceneRendering.cpp:3294`).
pub const LUMEN_MAX_VIEWS: usize = 4;
/// UE 5.9.0 `r.LumenScene.SurfaceCache.CardClipSphereCulling.GuardBandFraction = 0.02`.
pub const SC_CARD_CLIP_SPHERE_GUARD_BAND_FRACTION: f32 = 0.02;
/// UE 5.9.0 Far Field card max distance (`40000 cm = 400 m`) and texel density (`0.001 texels/cm = 0.1 texels/m`).
pub const SC_FAR_FIELD_CARD_MAX_DIST_M: f32 = 400.0;
pub const SC_FAR_FIELD_TEXEL_DENSITY_PER_M: f32 = 0.1;
pub const SC_CARD_FLAG_FAR_FIELD: u32 = 1u32 << 25;

/// UE 5.9.0 `BaseScalability.ini` Surface Cache scalability parameters
/// (`LumenSceneRendering.cpp:161-263`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SurfaceCacheScalabilityConfig {
    /// UE 5.9.0 `r.LumenScene.SurfaceCache.CardTexelDensityScale` (`100.0` default, `50.0` low).
    pub card_texel_density_scale: f32,
    /// UE 5.9.0 `r.LumenScene.SurfaceCache.CardMinResolution` (`4` default/med, `2` low/high/ultra).
    pub card_min_resolution: u32,
    /// UE 5.9.0 `r.LumenScene.SurfaceCache.CardMaxResolution` (`512` default, `256` low).
    pub card_max_resolution: u32,
    /// UE 5.9.0 `r.LumenScene.SurfaceCache.CardClipSphereCulling.Radius` in meters (`0.0` off, `25.0` low).
    pub card_clip_sphere_radius: f32,
    /// UE 5.9.0 `r.MeshCardRepresentation.SkeletalMesh` (`true` default, `false` low).
    pub skeletal_mesh_cards: bool,
}

impl Default for SurfaceCacheScalabilityConfig {
    fn default() -> Self {
        Self {
            card_texel_density_scale: SC_TEXEL_DENSITY_SCALE,
            card_min_resolution: SC_CARD_MIN_RESOLUTION,
            card_max_resolution: SC_CARD_MAX_RES_TEXELS,
            card_clip_sphere_radius: 0.0,
            skeletal_mesh_cards: true,
        }
    }
}

pub const GPU_MESH_CARDS_STRIDE_BYTES: usize = 80; // 5 x vec4
pub const GPU_CARD_DATA_STRIDE_BYTES: usize = 96; // 6 x vec4
pub const GPU_CARD_PAGE_DATA_STRIDE_BYTES: usize = 64; // 4 x vec4
pub const GPU_PAGE_TABLE_ENTRY_BYTES: usize = 8; // vec2<u32>
pub const GPU_SC_PARAMS_BYTES: usize = 32; // 2 x vec4

/// Bit 31 of a `(queue_or_tagged_mat, shader_id)` pair in `PHYS_PREPARE_SURFACE_CACHE`
/// tags a Custom Surface RT WPO compute shader entry (`material_id -> wpo_deform_shader_id`).
pub const SC_CUSTOM_ENTRY_WPO_FLAG: u32 = 1u32 << 31;

/// Parsed parameters from `PHYS_PREPARE_SURFACE_CACHE`.
#[derive(Clone, Debug)]
pub struct SurfaceCachePrepareRequest {
    pub atlas_size: u32,
    pub default_card_shader_id: u32,
    pub camera_pos: [f32; 3],
    pub cached_pre_exposure: f32,
    pub max_captures_per_frame: u32,
    pub custom_shader_by_queue: HashMap<u16, u32>,
    pub custom_wpo_shader_by_material: HashMap<u32, u32>,
}

/// Physical rectangle in texels inside an atlas (`PhysicalPageSize = 128` aligned for full pages,
/// `8`-texel aligned for sub-page bins).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PhysicalRect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    /// Full page index (`0..total_full_pages`) that backs this allocation.
    pub backing_page: u32,
    /// `u32::MAX` for a full `128x128` page; `0..255` for a sub-page bin slot.
    pub bin_slot: u32,
}

#[derive(Clone, Debug)]
struct PageBinBlock {
    backing_page: u32,
    page_x: u32,
    page_y: u32,
    slots_used: Vec<bool>,
    used_count: u32,
}

#[derive(Clone, Debug, Default)]
struct PageBin {
    cols: u32,
    rows: u32,
    blocks: Vec<PageBinBlock>,
}

/// Exact two-tier physical atlas allocator mirroring UE `FLumenSurfaceCacheAllocator`.
#[derive(Clone, Debug)]
pub struct SurfaceCacheAllocator {
    atlas_w: u32,
    atlas_h: u32,
    pages_x: u32,
    full_pages_used: Vec<bool>,
    full_used_count: u32,
    bins: Vec<PageBin>,
    occupied_texels: u64,
}

impl SurfaceCacheAllocator {
    pub fn new(atlas_w: u32, atlas_h: u32) -> Self {
        let pages_x = (atlas_w / SC_PHYSICAL_PAGE_SIZE).max(1);
        let pages_y = (atlas_h / SC_PHYSICAL_PAGE_SIZE).max(1);
        let total_pages = (pages_x * pages_y) as usize;
        let mut bins = vec![PageBin::default(); 64];
        for lx in 3..=7u32 {
            for ly in 3..=7u32 {
                let w = 1u32 << lx;
                let h = 1u32 << ly;
                let idx = (lx + ly * 8) as usize;
                bins[idx] = PageBin {
                    cols: SC_PHYSICAL_PAGE_SIZE / w,
                    rows: SC_PHYSICAL_PAGE_SIZE / h,
                    blocks: Vec::new(),
                };
            }
        }
        Self {
            atlas_w: pages_x * SC_PHYSICAL_PAGE_SIZE,
            atlas_h: pages_y * SC_PHYSICAL_PAGE_SIZE,
            pages_x,
            full_pages_used: vec![false; total_pages],
            full_used_count: 0,
            bins,
            occupied_texels: 0,
        }
    }

    pub fn reset(&mut self) {
        self.full_pages_used.fill(false);
        self.full_used_count = 0;
        self.occupied_texels = 0;
        for bin in &mut self.bins {
            bin.blocks.clear();
        }
    }

    pub fn atlas_size(&self) -> (u32, u32) {
        (self.atlas_w, self.atlas_h)
    }

    pub fn total_texels(&self) -> u64 {
        u64::from(self.atlas_w) * u64::from(self.atlas_h)
    }

    pub fn occupied_texels(&self) -> u64 {
        self.occupied_texels
    }

    pub fn free_full_pages(&self) -> u32 {
        (self.full_pages_used.len() as u32).saturating_sub(self.full_used_count)
    }

    /// Non-mutating space check mirroring UE 5.9.0 `FLumenSurfaceCacheAllocator::IsSpaceAvailable`
    /// (`LumenSceneRendering.cpp:1192`).
    pub fn can_alloc_card(&self, pages_x: u32, pages_y: u32, page_w: u32, page_h: u32) -> bool {
        let needed_pages = pages_x.saturating_mul(pages_y);
        if needed_pages == 0 {
            return false;
        }
        let w = page_w
            .clamp(SC_MIN_CARD_RESOLUTION, SC_PHYSICAL_PAGE_SIZE)
            .next_power_of_two();
        let h = page_h
            .clamp(SC_MIN_CARD_RESOLUTION, SC_PHYSICAL_PAGE_SIZE)
            .next_power_of_two();
        if w == SC_PHYSICAL_PAGE_SIZE && h == SC_PHYSICAL_PAGE_SIZE {
            return self.free_full_pages() >= needed_pages;
        }
        let lx = w.trailing_zeros();
        let ly = h.trailing_zeros();
        let bin_idx = (lx + ly * 8) as usize;
        let Some(bin) = self.bins.get(bin_idx) else {
            return false;
        };
        let slots_per_block = bin.cols.saturating_mul(bin.rows).max(1);
        let mut free_slots: u32 = 0;
        for block in &bin.blocks {
            free_slots = free_slots
                .saturating_add((block.slots_used.len() as u32).saturating_sub(block.used_count));
            if free_slots >= needed_pages {
                return true;
            }
        }
        let missing = needed_pages.saturating_sub(free_slots);
        let extra_blocks = missing.div_ceil(slots_per_block);
        self.free_full_pages() >= extra_blocks
    }

    /// A smaller mip can reuse a backing page only when no other card shares it.
    /// Sub-page mips occupy exactly one slot, while multi-page mips use full pages.
    fn releases_full_page(&self, rect: PhysicalRect) -> bool {
        if rect.bin_slot == u32::MAX {
            return true;
        }
        let bin = (rect.w.trailing_zeros() + rect.h.trailing_zeros() * 8) as usize;
        self.bins[bin]
            .blocks
            .iter()
            .any(|block| block.backing_page == rect.backing_page && block.used_count == 1)
    }

    fn alloc_full_page(&mut self) -> Option<(u32, u32, u32)> {
        let idx = self.full_pages_used.iter().position(|used| !*used)?;
        self.full_pages_used[idx] = true;
        self.full_used_count += 1;
        let p = idx as u32;
        let px = (p % self.pages_x) * SC_PHYSICAL_PAGE_SIZE;
        let py = (p / self.pages_x) * SC_PHYSICAL_PAGE_SIZE;
        Some((p, px, py))
    }

    fn free_full_page(&mut self, page_idx: u32) {
        let i = page_idx as usize;
        if i < self.full_pages_used.len() && self.full_pages_used[i] {
            self.full_pages_used[i] = false;
            self.full_used_count = self.full_used_count.saturating_sub(1);
        }
    }

    /// Allocates a single physical tile/page of power-of-two size `w x h` (`8..=128`).
    pub fn alloc(&mut self, w: u32, h: u32) -> Option<PhysicalRect> {
        let w = w
            .clamp(SC_MIN_CARD_RESOLUTION, SC_PHYSICAL_PAGE_SIZE)
            .next_power_of_two();
        let h = h
            .clamp(SC_MIN_CARD_RESOLUTION, SC_PHYSICAL_PAGE_SIZE)
            .next_power_of_two();
        if w == SC_PHYSICAL_PAGE_SIZE && h == SC_PHYSICAL_PAGE_SIZE {
            let (p, px, py) = self.alloc_full_page()?;
            self.occupied_texels += u64::from(w) * u64::from(h);
            return Some(PhysicalRect {
                x: px,
                y: py,
                w,
                h,
                backing_page: p,
                bin_slot: u32::MAX,
            });
        }
        let lx = w.trailing_zeros();
        let ly = h.trailing_zeros();
        let bin_idx = (lx + ly * 8) as usize;
        let cols = self.bins[bin_idx].cols;
        if let Some(block) = self.bins[bin_idx]
            .blocks
            .iter_mut()
            .find(|b| (b.used_count as usize) < b.slots_used.len())
        {
            let slot = block.slots_used.iter().position(|u| !*u)?;
            block.slots_used[slot] = true;
            block.used_count += 1;
            let sx = (slot as u32) % cols;
            let sy = (slot as u32) / cols;
            self.occupied_texels += u64::from(w) * u64::from(h);
            return Some(PhysicalRect {
                x: block.page_x + sx * w,
                y: block.page_y + sy * h,
                w,
                h,
                backing_page: block.backing_page,
                bin_slot: slot as u32,
            });
        }
        let (p, px, py) = self.alloc_full_page()?;
        let bin = &mut self.bins[bin_idx];
        let total_slots = (bin.cols * bin.rows) as usize;
        let mut slots_used = vec![false; total_slots];
        slots_used[0] = true;
        bin.blocks.push(PageBinBlock {
            backing_page: p,
            page_x: px,
            page_y: py,
            slots_used,
            used_count: 1,
        });
        self.occupied_texels += u64::from(w) * u64::from(h);
        Some(PhysicalRect {
            x: px,
            y: py,
            w,
            h,
            backing_page: p,
            bin_slot: 0,
        })
    }

    pub fn free(&mut self, rect: PhysicalRect) {
        self.occupied_texels = self
            .occupied_texels
            .saturating_sub(u64::from(rect.w) * u64::from(rect.h));
        if rect.bin_slot == u32::MAX {
            self.free_full_page(rect.backing_page);
            return;
        }
        let lx = rect.w.trailing_zeros();
        let ly = rect.h.trailing_zeros();
        let bin_idx = (lx + ly * 8) as usize;
        if bin_idx >= self.bins.len() {
            return;
        }
        let mut release_page = None;
        if let Some(pos) = self.bins[bin_idx]
            .blocks
            .iter()
            .position(|b| b.backing_page == rect.backing_page)
        {
            let block = &mut self.bins[bin_idx].blocks[pos];
            let s = rect.bin_slot as usize;
            if s < block.slots_used.len() && block.slots_used[s] {
                block.slots_used[s] = false;
                block.used_count = block.used_count.saturating_sub(1);
            }
            if block.used_count == 0 {
                release_page = Some(block.backing_page);
                self.bins[bin_idx].blocks.swap_remove(pos);
            }
        }
        if let Some(p) = release_page {
            self.free_full_page(p);
        }
    }
}

/// Canonical 6-axis right-handed card frames (`X x Y = +Z`, camera looks along `-Z`, `+X` = U right,
/// `+Y` = V up). Matches `shuffle_card_axes` in WGSL and UE `AxisAlignedDirectionIndex` (`0=-X..5=+Z`).
#[derive(Clone, Copy, Debug)]
pub struct CardAxisFrame {
    pub dir_index: u32,
    pub axis_x: [f32; 3],
    pub axis_y: [f32; 3],
    pub axis_z: [f32; 3],
    /// 9-bit UE-style ShuffleAxes packing: `(z_code << 6) | (y_code << 3) | x_code`,
    /// where each 3-bit code is `(axis_index << 1) | sign_bit (1=+, 0=-)`.
    pub packed_axes: u32,
}

pub const CARD_AXIS_FRAMES: [CardAxisFrame; 6] = [
    // 0: -X  => X=(0,0,+1) [+Z=5], Y=(0,+1,0) [+Y=3], Z=(-1,0,0) [-X=0]
    CardAxisFrame {
        dir_index: 0,
        axis_x: [0.0, 0.0, 1.0],
        axis_y: [0.0, 1.0, 0.0],
        axis_z: [-1.0, 0.0, 0.0],
        packed_axes: (0 << 6) | (3 << 3) | 5,
    },
    // 1: +X  => X=(0,0,-1) [-Z=4], Y=(0,+1,0) [+Y=3], Z=(+1,0,0) [+X=1]
    CardAxisFrame {
        dir_index: 1,
        axis_x: [0.0, 0.0, -1.0],
        axis_y: [0.0, 1.0, 0.0],
        axis_z: [1.0, 0.0, 0.0],
        packed_axes: (1 << 6) | (3 << 3) | 4,
    },
    // 2: -Y  => X=(+1,0,0) [+X=1], Y=(0,0,+1) [+Z=5], Z=(0,-1,0) [-Y=2]
    CardAxisFrame {
        dir_index: 2,
        axis_x: [1.0, 0.0, 0.0],
        axis_y: [0.0, 0.0, 1.0],
        axis_z: [0.0, -1.0, 0.0],
        packed_axes: (2 << 6) | (5 << 3) | 1,
    },
    // 3: +Y  => X=(+1,0,0) [+X=1], Y=(0,0,-1) [-Z=4], Z=(0,+1,0) [+Y=3]
    CardAxisFrame {
        dir_index: 3,
        axis_x: [1.0, 0.0, 0.0],
        axis_y: [0.0, 0.0, -1.0],
        axis_z: [0.0, 1.0, 0.0],
        packed_axes: (3 << 6) | (4 << 3) | 1,
    },
    // 4: -Z  => X=(-1,0,0) [-X=0], Y=(0,+1,0) [+Y=3], Z=(0,0,-1) [-Z=4]
    CardAxisFrame {
        dir_index: 4,
        axis_x: [-1.0, 0.0, 0.0],
        axis_y: [0.0, 1.0, 0.0],
        axis_z: [0.0, 0.0, -1.0],
        packed_axes: (4 << 6) | (3 << 3) | 0,
    },
    // 5: +Z  => X=(+1,0,0) [+X=1], Y=(0,+1,0) [+Y=3], Z=(0,0,+1) [+Z=5]
    CardAxisFrame {
        dir_index: 5,
        axis_x: [1.0, 0.0, 0.0],
        axis_y: [0.0, 1.0, 0.0],
        axis_z: [0.0, 0.0, 1.0],
        packed_axes: (5 << 6) | (3 << 3) | 1,
    },
];

/// Evaluates `ShuffleAxes(v, packed_axes)` matching WGSL `shuffle_card_axes`.
#[inline]
pub fn shuffle_card_axes(v: [f32; 3], packed_axes: u32) -> [f32; 3] {
    let pick = |code: u32| -> f32 {
        let axis = ((code >> 1) & 3) as usize;
        let sign = if (code & 1) != 0 { 1.0 } else { -1.0 };
        v[axis.min(2)] * sign
    };
    [
        pick(packed_axes & 7),
        pick((packed_axes >> 3) & 7),
        pick((packed_axes >> 6) & 7),
    ]
}

#[inline]
pub fn shuffle_card_axes_abs(v: [f32; 3], packed_axes: u32) -> [f32; 3] {
    let pick = |code: u32| -> f32 {
        let axis = ((code >> 1) & 3) as usize;
        v[axis.min(2)].abs()
    };
    [
        pick(packed_axes & 7),
        pick((packed_axes >> 3) & 7),
        pick((packed_axes >> 6) & 7),
    ]
}

#[inline]
fn dot3(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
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
fn len3(v: [f32; 3]) -> f32 {
    dot3(v, v).sqrt()
}

#[inline]
fn normalize3_or(v: [f32; 3], fallback: [f32; 3]) -> [f32; 3] {
    let l = len3(v);
    if l > 1e-6 {
        [v[0] / l, v[1] / l, v[2] / l]
    } else {
        fallback
    }
}

/// Decomposes a column-major 4x4 world matrix into orthonormal basis columns `(rx, ry, rz)`,
/// positive scales `(sx, sy, sz)`, and translation `t`. Handles negative determinants cleanly.
pub fn decompose_world_transform(m: &[f32; 16]) -> ([[f32; 3]; 3], [f32; 3], [f32; 3]) {
    let c0 = [m[0], m[1], m[2]];
    let c1 = [m[4], m[5], m[6]];
    let c2 = [m[8], m[9], m[10]];
    let t = [m[12], m[13], m[14]];
    let sx = len3(c0).max(1e-4);
    let sy = len3(c1).max(1e-4);
    let sz = len3(c2).max(1e-4);
    let rx = normalize3_or(c0, [1.0, 0.0, 0.0]);
    // Gram-Schmidt orthogonalize ry against rx, and ensure right-handed rz = rx x ry.
    let proj_y = dot3(c1, rx);
    let ry_orth = [
        c1[0] - rx[0] * proj_y,
        c1[1] - rx[1] * proj_y,
        c1[2] - rx[2] * proj_y,
    ];
    let ry = normalize3_or(ry_orth, [0.0, 1.0, 0.0]);
    let rz = normalize3_or(cross3(rx, ry), [0.0, 0.0, 1.0]);
    ([rx, ry, rz], [sx, sy, sz], t)
}

pub const SC_PAGE_FLAG_JUST_CAPTURED: u32 = 1 << 0;
pub const SC_PAGE_FLAG_LIGHT_DIRTY: u32 = 1 << 1;
pub const SC_PAGE_FLAG_UNCAPTURED: u32 = 1 << 2;
pub const SC_PAGE_FLAG_RESAMPLED: u32 = 1 << 3;

/// GPU texture format capabilities driving UE 5.9.0 Surface Cache compression & 32-bpp lighting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SurfaceCacheFormatCaps {
    pub rg11b10_renderable: bool,
    pub rg11b10_storage: bool,
    pub bc_compression: bool,
}

impl SurfaceCacheFormatCaps {
    pub const fn uncompressed(rg11b10_renderable: bool) -> Self {
        Self {
            rg11b10_renderable,
            rg11b10_storage: false,
            bc_compression: false,
        }
    }
}

/// Previous resident atlas rectangle for UE 5.9.0 `ResampleLightingHistory` on mip reallocation
/// or hi-res upgrade (`LumenSceneLighting.usf:735-859`).
#[derive(Clone, Copy, Debug)]
pub struct LightingResampleSource {
    pub old_phys_rect: [f32; 4],
    pub old_card_uv_rect: [f32; 4],
}

#[derive(Clone, Debug)]
struct ResidentPage {
    rect: PhysicalRect,
    card_uv_rect: [f32; 4],
    local_page_x: u32,
    local_page_y: u32,
    res_level_x: u32,
    res_level_y: u32,
    needs_capture: bool,
    /// True once this physical page has been captured at least once; prevents PageTable blackout
    /// when a material-dirty recapture overflows the per-frame capture budget.
    has_valid_capture: bool,
    pending_capture_rect: Option<PhysicalRect>,
    pending_is_recapture: bool,
    pending_resample_sources: Vec<LightingResampleSource>,
    last_used_frame: u64,
    gpu_page_index: u32,
    state_slot: u32,
}

#[derive(Clone, Debug)]
struct ResidentCard {
    dir_index: u32,
    packed_axes: u32,
    mc_origin: [f32; 3],
    mc_extent: [f32; 3],
    local_extent: [f32; 3],
    /// Unpadded card XY max half-extent in meters, matching UE `LumenCardCullingInfo.GetMaxCardExtent()`.
    raw_max_extent: f32,
    world_origin: [f32; 3],
    world_axis_x: [f32; 3],
    world_axis_y: [f32; 3],
    world_axis_z: [f32; 3],
    res_level_bias_x: u32,
    res_level_bias_y: u32,
    /// Always-resident Locked Low-Res mip (`PageTableOffset` / `MinAllocatedResLevel`).
    size_in_pages_x: u32,
    size_in_pages_y: u32,
    page_table_offset: u32,
    /// UE 5.9.0 `FLumenCardCullingInfo::bVisible`.
    is_visible: bool,
    /// UE 5.9.0 `FLumenCardCullingInfo::DesiredLockedResLevelOnLastAlloc` (0 = unallocated).
    desired_locked_res_level_on_last_alloc: u32,
    /// Actual allocated locked res level (`MinAllocatedResLevel`, 0 = unallocated).
    allocated_res_level: u32,
    /// Sparse per-page on-demand Hi-Res mip (`HiResPageTableOffset` / `MaxAllocatedResLevel`).
    hires_res_level: u32,
    hires_size_in_pages_x: u32,
    hires_size_in_pages_y: u32,
    hires_page_table_offset: u32,
    /// Latest per-card viewer distance in meters.
    card_viewer_dist: f32,
    pages: Vec<ResidentPage>,
    hires_pages: Vec<ResidentPage>,
}

fn collect_resample_sources(pages: &[ResidentPage]) -> Vec<LightingResampleSource> {
    pages
        .iter()
        .filter(|p| p.has_valid_capture)
        .map(|p| LightingResampleSource {
            old_phys_rect: [
                p.rect.x as f32,
                p.rect.y as f32,
                p.rect.w as f32,
                p.rect.h as f32,
            ],
            old_card_uv_rect: p.card_uv_rect,
        })
        .collect()
}

/// Retained identity, independent of both dense scene rows and relocatable GPU ranges.
/// FXK1 supplies ordinals within a batch, not persistent IDs across permutations.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
struct CardOwner {
    object_id: u32,
    member: Option<u32>,
}

#[derive(Clone, Debug)]
struct ResidentMeshCards {
    scene_epoch: u32,
    submesh_range: (usize, usize),
    scene_row: u32,
    mesh_id: u32,
    mesh_version: u64,
    skin_slot: u32,
    material_id: u32,
    material_struct_sig: u64,
    material_param_sig: u64,
    world_matrix: [f32; 16],
    world_origin: [f32; 3],
    /// Columns `[rx, ry, rz]` of LocalToWorld rotation (so `WorldToLocalRot[row]` = column `row`).
    basis: [[f32; 3]; 3],
    mostly_two_sided: bool,
    is_emissive_light_source: bool,
    is_far_field: bool,
    neg_det: bool,
    lighting_channels: u32,
    cards: Vec<ResidentCard>,
    card_lookup: [u32; 6],
    last_seen_frame: u64,
    viewer_dist: f32,
    used_tight_bounds: bool,
    used_card_template: bool,
    gpu_mesh_cards_index: u32,
}

#[derive(Clone, Copy, Debug)]
struct SurfaceCacheRequest {
    oid: CardOwner,
    card_local_idx: usize,
    res_level: u32,
    local_page_xy: Option<(u32, u32)>,
    distance_bin: usize,
    req_distance_m: f32,
    is_recapture: bool,
    is_hires_feedback: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DecodedFeedbackEntry {
    pub card_idx: u32,
    pub desired_res_level: u32,
    pub local_px: u32,
    pub local_py: u32,
    pub hits: u32,
}

/// Decodes the compacted GPU feedback buffer laid out by `feedback-compact.wgsl`:
/// `[0]=compacted_count`, `[1]=raw_total`, `[2+2*i]=packed_a`, `[3+2*i]=packed_b`.
pub(crate) fn decode_feedback_compacted(words: &[u32]) -> (u32, Vec<DecodedFeedbackEntry>) {
    if words.len() < 2 {
        return (0, Vec::new());
    }
    let max_entries = ((words.len() - 2) / 2).min(SC_FEEDBACK_UNIQUE_ELEMENTS);
    let count = (words[0] as usize).min(max_entries);
    let raw_total = words[1];
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let packed_a = words[2 + i * 2];
        let packed_b = words[3 + i * 2];
        let card_idx = packed_a & 0x00FF_FFFF;
        let desired_res_level = ((packed_a >> 24) & 0xFF).clamp(SC_MIN_RES_LEVEL, SC_MAX_RES_LEVEL);
        let local_px = packed_b & 0xFF;
        let local_py = (packed_b >> 8) & 0xFF;
        let hits = (packed_b >> 16) & 0xFFFF;
        out.push(DecodedFeedbackEntry {
            card_idx,
            desired_res_level,
            local_px,
            local_py,
            hits,
        });
    }
    (raw_total, out)
}

/// UE 5.9.0 `LumenSurfaceCacheFeedback.cpp:367-379`: hi-res feedback requests sit behind locked
/// low-res cards by `+25m` plus up to `+25m` weighted by `(1 - hits / raw_total)`.
pub(crate) fn feedback_priority_distance(card_dist_m: f32, hits: u32, raw_total: u32) -> f32 {
    let frac = if raw_total > 0 {
        (hits as f32 / raw_total as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };
    card_dist_m
        + SC_REALLOC_DISTANCE_PENALTY_M
        + SC_REALLOC_DISTANCE_PENALTY_M * (1.0 - frac)
}

enum FeedbackReadbackSlotState {
    Free,
    Copied,
    /// `0` = pending, `1` = mapped ok, `2` = failed.
    Mapping(Arc<AtomicU8>),
}

struct FeedbackReadbackSlot {
    staging_buf: wgpu::Buffer,
    state: FeedbackReadbackSlotState,
    frame_id: u64,
    card_index_map: Vec<(CardOwner, usize)>,
}

/// One card page scheduled for orthographic rasterization into the transient `512x512` Capture Atlas
/// and subsequent copy into the persistent Surface Cache atlases this frame.
#[derive(Clone, Debug)]
pub struct PendingCardCapture {
    pub scene_row: u32,
    /// Current offset in the synchronized group 2 batch region, if instanced.
    pub batch_offset: Option<u32>,
    pub mesh_id: u32,
    pub skin_slot: u32,
    pub material_id: u32,
    pub material_queue: u16,
    pub card_shader_id: u32,
    pub render_state_bits: u32,
    pub vertex_layout_id: u16,
    pub submeshes: Vec<SubmeshRange>,
    pub capture_rect: PhysicalRect,
    pub physical_rect: PhysicalRect,
    pub card_uv_rect: [f32; 4],
    pub world_origin: [f32; 3],
    pub world_axis_x: [f32; 3],
    pub world_axis_y: [f32; 3],
    pub world_axis_z: [f32; 3],
    pub local_extent: [f32; 3],
    pub cached_pre_exposure: f32,
    pub elapsed_seconds: f32,
    pub is_recapture: bool,
    pub gpu_page_index: u32,
    pub resample_sources: Vec<LightingResampleSource>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SurfaceCacheStats {
    pub atlas_size: u32,
    pub mesh_cards_count: u32,
    pub cards_count: u32,
    pub pages_count: u32,
    pub captured_this_frame: u32,
    pub culled_cards: u32,
    pub downgraded_cards: u32,
    pub evicted_pages: u32,
    pub feedback_requests_received: u32,
    pub feedback_hires_upgrades: u32,
    pub feedback_hires_downgrades: u32,
    pub exposure_epoch_recaches: u32,
    pub occupied_texels: u64,
    pub total_texels: u64,
    pub estimated_atlas_vram_bytes: u64,
}

pub(crate) struct SurfaceCacheAtlases {
    pub(crate) atlas_size: u32,
    pub(crate) albedo_format: wgpu::TextureFormat,
    pub(crate) normal_format: wgpu::TextureFormat,
    pub(crate) emissive_format: wgpu::TextureFormat,
    pub(crate) lighting_format: wgpu::TextureFormat,
    pub(crate) bc_compression: bool,
    _depth_tex: wgpu::Texture,
    pub(crate) depth_view: wgpu::TextureView,
    pub(crate) albedo_tex: wgpu::Texture,
    pub(crate) albedo_view: wgpu::TextureView,
    pub(crate) normal_tex: wgpu::Texture,
    pub(crate) normal_view: wgpu::TextureView,
    pub(crate) emissive_tex: wgpu::Texture,
    pub(crate) emissive_view: wgpu::TextureView,
    _direct_tex: wgpu::Texture,
    pub(crate) direct_view: wgpu::TextureView,
    _indirect_tex: wgpu::Texture,
    pub(crate) indirect_view: wgpu::TextureView,
    _final_tex: wgpu::Texture,
    pub(crate) final_view: wgpu::TextureView,
    pub(crate) tile_shadow_ds_buf: wgpu::Buffer,
    _cap_albedo_tex: wgpu::Texture,
    pub(crate) cap_albedo_view: wgpu::TextureView,
    _cap_normal_tex: wgpu::Texture,
    pub(crate) cap_normal_view: wgpu::TextureView,
    _cap_emissive_tex: wgpu::Texture,
    pub(crate) cap_emissive_view: wgpu::TextureView,
    _cap_depth_tex: wgpu::Texture,
    pub(crate) cap_depth_view: wgpu::TextureView,
    _cap_direct_tex: wgpu::Texture,
    pub(crate) cap_direct_view: wgpu::TextureView,
    _cap_indirect_tex: wgpu::Texture,
    pub(crate) cap_indirect_view: wgpu::TextureView,
    pub(crate) copy_pipeline: Option<wgpu::RenderPipeline>,
    pub(crate) copy_depth_pipeline: Option<wgpu::RenderPipeline>,
    pub(crate) copy_lighting_pipeline: Option<wgpu::RenderPipeline>,
    pub(crate) copy_bgl: Option<wgpu::BindGroupLayout>,
    pub(crate) copy_quads_buf: Option<wgpu::Buffer>,
    pub(crate) copy_quads_bg: Option<wgpu::BindGroup>,
    pub(crate) resample_pipeline: Option<wgpu::RenderPipeline>,
    pub(crate) resample_bgl: Option<wgpu::BindGroupLayout>,
    pub(crate) resample_quads_buf: Option<wgpu::Buffer>,
    pub(crate) resample_sources_buf: Option<wgpu::Buffer>,
    pub(crate) resample_bg: Option<wgpu::BindGroup>,
    pub(crate) bc_compress_pipeline: Option<wgpu::ComputePipeline>,
    pub(crate) bc_compress_bgl: Option<wgpu::BindGroupLayout>,
    pub(crate) bc_compress_bg: Option<wgpu::BindGroup>,
    pub(crate) bc_albedo_buf: Option<wgpu::Buffer>,
    pub(crate) bc_normal_buf: Option<wgpu::Buffer>,
    pub(crate) bc_emissive_buf: Option<wgpu::Buffer>,
    pub(crate) bc_params_buf: Option<wgpu::Buffer>,
    pub(crate) capture_view_buf: Option<wgpu::Buffer>,
    pub(crate) capture_view_bg: Option<wgpu::BindGroup>,
    pub(crate) capture_rows_buf: Option<wgpu::Buffer>,
    pub(crate) capture_rows_bg: Option<wgpu::BindGroup>,
}

fn format_bytes_per_texel_x4(fmt: wgpu::TextureFormat) -> u64 {
    match fmt {
        wgpu::TextureFormat::Bc5RgUnorm
        | wgpu::TextureFormat::Bc6hRgbUfloat
        | wgpu::TextureFormat::Bc7RgbaUnorm => 4, // 1 B/px (16B per 4x4 block)
        wgpu::TextureFormat::R16Float | wgpu::TextureFormat::Rg8Unorm => 8, // 2 B/px
        wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Rg11b10Ufloat => 16, // 4 B/px
        wgpu::TextureFormat::Rgba16Float => 32, // 8 B/px
        _ => 16,
    }
}

fn make_bc_clear_chunk(device: &wgpu::Device, block: [u32; 4], blocks_per_side: u32) -> wgpu::Buffer {
    let total_blocks = (blocks_per_side as usize) * (blocks_per_side as usize);
    let mut bytes = Vec::with_capacity(total_blocks * 16);
    let b0 = block[0].to_le_bytes();
    let b1 = block[1].to_le_bytes();
    let b2 = block[2].to_le_bytes();
    let b3 = block[3].to_le_bytes();
    for _ in 0..total_blocks {
        bytes.extend_from_slice(&b0);
        bytes.extend_from_slice(&b1);
        bytes.extend_from_slice(&b2);
        bytes.extend_from_slice(&b3);
    }
    let buf = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("kernel.sc.bc_clear_chunk"),
        size: bytes.len() as u64,
        usage: wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: true,
    });
    buf.slice(..)
        .get_mapped_range_mut()
        .expect("mapped bc clear chunk")
        .copy_from_slice(&bytes);
    buf.unmap();
    buf
}

fn encode_bc_clear_atlas(
    encoder: &mut wgpu::CommandEncoder,
    dst_tex: &wgpu::Texture,
    chunk_buf: &wgpu::Buffer,
    atlas_size: u32,
    chunk_px: u32,
) {
    let bytes_per_row = (chunk_px / 4) * 16;
    let rows_per_image = chunk_px / 4;
    let mut y = 0u32;
    while y < atlas_size {
        let h = chunk_px.min(atlas_size - y);
        let mut x = 0u32;
        while x < atlas_size {
            let w = chunk_px.min(atlas_size - x);
            encoder.copy_buffer_to_texture(
                wgpu::TexelCopyBufferInfo {
                    buffer: chunk_buf,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(bytes_per_row),
                        rows_per_image: Some(rows_per_image),
                    },
                },
                wgpu::TexelCopyTextureInfo {
                    texture: dst_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d { x, y, z: 0 },
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::Extent3d {
                    width: w,
                    height: h,
                    depth_or_array_layers: 1,
                },
            );
            x += chunk_px;
        }
        y += chunk_px;
    }
}

impl SurfaceCacheAtlases {
    pub(crate) fn estimated_vram_bytes(&self) -> u64 {
        let texels = u64::from(self.atlas_size) * u64::from(self.atlas_size);
        let sum_x4 = format_bytes_per_texel_x4(wgpu::TextureFormat::R16Float)
            + format_bytes_per_texel_x4(self.albedo_format)
            + format_bytes_per_texel_x4(self.normal_format)
            + format_bytes_per_texel_x4(self.emissive_format)
            + 3 * format_bytes_per_texel_x4(self.lighting_format);
        (texels * sum_x4) / 4
    }

    fn clear_persistent(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        frame_batch: &mut FrameBatchState,
    ) {
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("kernel.sc.init_clear"),
        });
        let mut temp_bufs: Vec<wgpu::Buffer> = Vec::new();
        if self.bc_compression {
            {
                let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("kernel.sc.init_clear_depth.pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &self.depth_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 1.0,
                                g: 1.0,
                                b: 1.0,
                                a: 1.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
            }
            let chunk_px = self.atlas_size.min(512);
            let blocks_per_side = (chunk_px / 4).max(1);
            let alb_buf = make_bc_clear_chunk(device, [0x40, 0, 0, 0], blocks_per_side);
            let nrm_buf = make_bc_clear_chunk(device, [0x8080, 0, 0x8080, 0], blocks_per_side);
            let emi_buf = make_bc_clear_chunk(device, [0x03, 0, 0, 0], blocks_per_side);
            encode_bc_clear_atlas(&mut enc, &self.albedo_tex, &alb_buf, self.atlas_size, chunk_px);
            encode_bc_clear_atlas(&mut enc, &self.normal_tex, &nrm_buf, self.atlas_size, chunk_px);
            encode_bc_clear_atlas(
                &mut enc,
                &self.emissive_tex,
                &emi_buf,
                self.atlas_size,
                chunk_px,
            );
            temp_bufs.extend([alb_buf, nrm_buf, emi_buf]);
        } else {
            let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.sc.init_clear.pass"),
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment {
                        view: &self.depth_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 1.0,
                                g: 1.0,
                                b: 1.0,
                                a: 1.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &self.albedo_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &self.normal_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 0.5,
                                g: 0.5,
                                b: 0.0,
                                a: 0.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &self.emissive_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                ],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        {
            let _rp_lit = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.sc.init_clear_lighting.pass"),
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment {
                        view: &self.direct_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &self.indirect_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &self.final_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                ],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        enc.clear_buffer(&self.tile_shadow_ds_buf, 0, None);
        frame_batch.submit_or_enqueue(queue, enc.finish(), temp_bufs);
    }

    fn retire(self, frame_batch: &mut FrameBatchState) {
        for tex in [
            self._depth_tex,
            self.albedo_tex,
            self.normal_tex,
            self.emissive_tex,
            self._direct_tex,
            self._indirect_tex,
            self._final_tex,
            self._cap_albedo_tex,
            self._cap_normal_tex,
            self._cap_emissive_tex,
            self._cap_depth_tex,
            self._cap_direct_tex,
            self._cap_indirect_tex,
        ] {
            frame_batch.defer_or_destroy_texture(tex);
        }
        frame_batch.defer_or_destroy_buffer(self.tile_shadow_ds_buf);
        for buf in [
            self.copy_quads_buf,
            self.resample_quads_buf,
            self.resample_sources_buf,
            self.bc_albedo_buf,
            self.bc_normal_buf,
            self.bc_emissive_buf,
            self.bc_params_buf,
            self.capture_view_buf,
            self.capture_rows_buf,
        ]
        .into_iter()
        .flatten()
        {
            frame_batch.defer_or_destroy_buffer(buf);
        }
    }
}

/// Complete UE 5.8.1-aligned Surface Cache runtime state owned by `WgpuKernelExecutor`.
pub struct SurfaceCacheState {
    allocator: SurfaceCacheAllocator,
    capture_allocator: SurfaceCacheAllocator,
    resident_by_object: HashMap<CardOwner, ResidentMeshCards>,
    /// Min-heap of evictable (stale/unlocked) pages keyed by `(last_used_frame, owner, card_idx, state_slot)`
    /// mirroring UE 5.9.0 `FLumenSceneData::UnlockedAllocationHeap` (`LumenScene.cpp:2154`).
    evictable_page_heap: BinaryHeap<Reverse<(u64, CardOwner, usize, u32)>>,
    /// Separate min-heap for GPU-feedback-upgraded hi-res pages (`MaxFramesSinceLastUsed = 256`).
    unlocked_hires_heap: BinaryHeap<Reverse<(u64, CardOwner, usize, u32)>>,
    feedback_raw_buf: Option<wgpu::Buffer>,
    feedback_compacted_buf: Option<wgpu::Buffer>,
    feedback_readback_ring: Vec<FeedbackReadbackSlot>,
    feedback_card_index_map: Vec<(CardOwner, usize)>,
    row_to_mesh_cards: Vec<u32>,
    prev_row_to_mesh_cards: Vec<u32>,
    mapping_generation: u64,
    pending_captures: Vec<PendingCardCapture>,
    frame_counter: u64,
    atlas_size: u32,
    mesh_cards_buf: Option<wgpu::Buffer>,
    cards_buf: Option<wgpu::Buffer>,
    card_pages_buf: Option<wgpu::Buffer>,
    page_table_buf: Option<wgpu::Buffer>,
    params_buf: Option<wgpu::Buffer>,
    page_state_buf: Option<wgpu::Buffer>,
    page_state_capacity: u32,
    next_page_state_slot: u32,
    free_page_state_slots: Vec<u32>,
    dirty_page_state_slots: Vec<u32>,
    last_light_hash: u64,
    last_skin_joints_gen: u64,
    current_cached_pre_exposure: f32,
    exposure_epoch_recaches: u32,
    pub(crate) lighting_storage_specialized_gen: u64,
    pub(crate) skinned_card_shaders: HashMap<(u32, u8), u32>,
    pub(crate) atlases: Option<SurfaceCacheAtlases>,
    scalability: SurfaceCacheScalabilityConfig,
    /// Optional additional view origins (up to `LUMEN_MAX_VIEWS - 1 = 3`) for stereo / split-screen
    /// minimum-distance card retention without fighting over page eviction. Empty on single-view.
    extra_camera_positions: Vec<[f32; 3]>,
    last_stats: SurfaceCacheStats,
    scratch_mesh_cards_bytes: Vec<u8>,
    scratch_cards_bytes: Vec<u8>,
    scratch_card_pages_bytes: Vec<u8>,
    scratch_page_table_bytes: Vec<u8>,
}

impl Default for SurfaceCacheState {
    fn default() -> Self {
        Self::new()
    }
}

impl SurfaceCacheState {
    pub fn new() -> Self {
        Self {
            allocator: SurfaceCacheAllocator::new(SC_DEFAULT_ATLAS_SIZE, SC_DEFAULT_ATLAS_SIZE),
            capture_allocator: SurfaceCacheAllocator::new(
                SC_CAPTURE_ATLAS_SIZE,
                SC_CAPTURE_ATLAS_SIZE,
            ),
            resident_by_object: HashMap::new(),
            evictable_page_heap: BinaryHeap::new(),
            unlocked_hires_heap: BinaryHeap::new(),
            feedback_raw_buf: None,
            feedback_compacted_buf: None,
            feedback_readback_ring: Vec::new(),
            feedback_card_index_map: Vec::new(),
            row_to_mesh_cards: Vec::new(),
            prev_row_to_mesh_cards: Vec::new(),
            mapping_generation: 0,
            pending_captures: Vec::new(),
            frame_counter: 0,
            atlas_size: SC_DEFAULT_ATLAS_SIZE,
            mesh_cards_buf: None,
            cards_buf: None,
            card_pages_buf: None,
            page_table_buf: None,
            params_buf: None,
            page_state_buf: None,
            page_state_capacity: 0,
            next_page_state_slot: 0,
            free_page_state_slots: Vec::new(),
            dirty_page_state_slots: Vec::new(),
            last_light_hash: 0,
            last_skin_joints_gen: 0,
            current_cached_pre_exposure: 1.0,
            exposure_epoch_recaches: 0,
            lighting_storage_specialized_gen: 0,
            skinned_card_shaders: HashMap::new(),
            atlases: None,
            scalability: SurfaceCacheScalabilityConfig::default(),
            extra_camera_positions: Vec::new(),
            last_stats: SurfaceCacheStats::default(),
            scratch_mesh_cards_bytes: Vec::new(),
            scratch_cards_bytes: Vec::new(),
            scratch_card_pages_bytes: Vec::new(),
            scratch_page_table_bytes: Vec::new(),
        }
    }

    pub fn stats(&self) -> SurfaceCacheStats {
        self.last_stats
    }

    pub fn set_scalability_config(&mut self, cfg: SurfaceCacheScalabilityConfig) {
        self.scalability = SurfaceCacheScalabilityConfig {
            card_texel_density_scale: if cfg.card_texel_density_scale.is_finite()
                && cfg.card_texel_density_scale > 0.0
            {
                cfg.card_texel_density_scale.clamp(1.0, 1000.0)
            } else {
                SC_TEXEL_DENSITY_SCALE
            },
            card_min_resolution: cfg.card_min_resolution.clamp(1, 1024),
            card_max_resolution: cfg
                .card_max_resolution
                .clamp(SC_MIN_CARD_RESOLUTION, SC_MAX_ATLAS_SIZE),
            card_clip_sphere_radius: if cfg.card_clip_sphere_radius.is_finite()
                && cfg.card_clip_sphere_radius > 0.0
            {
                cfg.card_clip_sphere_radius
            } else {
                0.0
            },
            skeletal_mesh_cards: cfg.skeletal_mesh_cards,
        };
    }

    pub fn scalability_config(&self) -> SurfaceCacheScalabilityConfig {
        self.scalability
    }

    pub fn should_generate_skeletal_mesh_cards(&self) -> bool {
        self.scalability.skeletal_mesh_cards
    }

    /// Marks resident skeletal mesh Surface Cache pages dirty for in-place recapture whenever
    /// uploaded skinning matrices (`s_skin_joints`) advance to a new animation pose generation.
    pub fn notify_skin_joints_generation(&mut self, skin_joints_gen: u64) {
        if skin_joints_gen == self.last_skin_joints_gen {
            return;
        }
        self.last_skin_joints_gen = skin_joints_gen;
        for rmc in self.resident_by_object.values_mut() {
            if rmc.skin_slot != 0 {
                for card in &mut rmc.cards {
                    for page in card.pages.iter_mut().chain(card.hires_pages.iter_mut()) {
                        page.needs_capture = true;
                    }
                }
            }
        }
    }

    /// Sets additional active camera origins (capped to `LUMEN_MAX_VIEWS - 1 = 3`) so stereo and
    /// split-screen views compute minimum distance across all active views when scoring cards.
    pub fn set_extra_camera_positions(&mut self, positions: &[[f32; 3]]) {
        self.extra_camera_positions.clear();
        for &pos in positions.iter().take(LUMEN_MAX_VIEWS.saturating_sub(1)) {
            if pos[0].is_finite() && pos[1].is_finite() && pos[2].is_finite() {
                self.extra_camera_positions.push(pos);
            }
        }
    }

    pub fn extra_camera_positions(&self) -> &[[f32; 3]] {
        &self.extra_camera_positions
    }

    /// Ordinary scene rows followed by the current retained batch ranges.
    /// Batch parents, unused capacity and nonresident members have no group.
    pub fn row_to_mesh_cards(&self) -> &[u32] {
        &self.row_to_mesh_cards
    }

    pub fn mapping_generation(&self) -> u64 {
        self.mapping_generation
    }

    /// Marks all resident Surface Cache pages using `material_id` dirty for in-place re-capture
    /// (called when an in-place texture write or material uniform param update changes surface data).
    /// Preserves physical page allocation, `has_valid_capture`, and direct/indirect lighting state
    /// (UE 5.9.0 `FLumenSceneData::InvalidateSurfaceCache` / `bResampleLastLighting`).
    pub fn mark_material_dirty(&mut self, material_id: u32) {
        for rmc in self.resident_by_object.values_mut() {
            if rmc.material_id == material_id {
                for card in &mut rmc.cards {
                    for page in &mut card.pages {
                        page.needs_capture = true;
                    }
                    for page in &mut card.hires_pages {
                        page.needs_capture = true;
                    }
                }
            }
        }
    }

    pub fn pending_captures(&self) -> &[PendingCardCapture] {
        &self.pending_captures
    }

    pub fn clear_pending_captures(&mut self) {
        self.pending_captures.clear();
    }

    pub fn mesh_cards_buffer(&self) -> Option<&wgpu::Buffer> {
        self.mesh_cards_buf.as_ref()
    }

    pub fn cards_buffer(&self) -> Option<&wgpu::Buffer> {
        self.cards_buf.as_ref()
    }

    pub fn card_pages_buffer(&self) -> Option<&wgpu::Buffer> {
        self.card_pages_buf.as_ref()
    }

    pub fn page_table_buffer(&self) -> Option<&wgpu::Buffer> {
        self.page_table_buf.as_ref()
    }

    pub fn params_buffer(&self) -> Option<&wgpu::Buffer> {
        self.params_buf.as_ref()
    }

    pub fn depth_view(&self) -> Option<&wgpu::TextureView> {
        self.atlases.as_ref().map(|a| &a.depth_view)
    }

    pub fn albedo_view(&self) -> Option<&wgpu::TextureView> {
        self.atlases.as_ref().map(|a| &a.albedo_view)
    }

    pub fn normal_view(&self) -> Option<&wgpu::TextureView> {
        self.atlases.as_ref().map(|a| &a.normal_view)
    }

    pub fn emissive_view(&self) -> Option<&wgpu::TextureView> {
        self.atlases.as_ref().map(|a| &a.emissive_view)
    }

    pub fn direct_view(&self) -> Option<&wgpu::TextureView> {
        self.atlases.as_ref().map(|a| &a.direct_view)
    }

    pub fn indirect_view(&self) -> Option<&wgpu::TextureView> {
        self.atlases.as_ref().map(|a| &a.indirect_view)
    }

    pub fn final_view(&self) -> Option<&wgpu::TextureView> {
        self.atlases.as_ref().map(|a| &a.final_view)
    }

    pub fn page_state_buffer(&self) -> Option<&wgpu::Buffer> {
        self.page_state_buf.as_ref()
    }

    pub fn tile_shadow_ds_buffer(&self) -> Option<&wgpu::Buffer> {
        self.atlases.as_ref().map(|a| &a.tile_shadow_ds_buf)
    }

    pub fn feedback_raw_buffer(&self) -> Option<&wgpu::Buffer> {
        self.feedback_raw_buf.as_ref()
    }

    pub fn feedback_compacted_buffer(&self) -> Option<&wgpu::Buffer> {
        self.feedback_compacted_buf.as_ref()
    }

    fn ensure_feedback_buffers(&mut self, device: &wgpu::Device) -> bool {
        if self.feedback_raw_buf.is_some()
            && self.feedback_compacted_buf.is_some()
            && self.feedback_readback_ring.len() == SC_FEEDBACK_MAX_READBACK_BUFFERS
        {
            return false;
        }
        if self.feedback_raw_buf.is_none() {
            self.feedback_raw_buf = Some(create_traceable_buffer(
                device,
                &wgpu::BufferDescriptor {
                    label: Some("kernel.sc.feedback_raw"),
                    size: SC_FEEDBACK_RAW_BYTES,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                },
            ));
        }
        if self.feedback_compacted_buf.is_none() {
            self.feedback_compacted_buf = Some(create_traceable_buffer(
                device,
                &wgpu::BufferDescriptor {
                    label: Some("kernel.sc.feedback_compacted"),
                    size: SC_FEEDBACK_COMPACTED_BYTES,
                    usage: wgpu::BufferUsages::STORAGE
                        | wgpu::BufferUsages::COPY_SRC
                        | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                },
            ));
        }
        while self.feedback_readback_ring.len() < SC_FEEDBACK_MAX_READBACK_BUFFERS {
            let idx = self.feedback_readback_ring.len();
            let staging_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(&format!("kernel.sc.feedback_readback.{idx}")),
                size: SC_FEEDBACK_COMPACTED_BYTES,
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.feedback_readback_ring.push(FeedbackReadbackSlot {
                staging_buf,
                state: FeedbackReadbackSlotState::Free,
                frame_id: 0,
                card_index_map: Vec::new(),
            });
        }
        true
    }

    /// Encodes a non-blocking GPU->staging copy of the compacted feedback buffer into a free slot
    /// of the 4-slot UE `MaxReadbackBuffers = 4` ring. Silently skips if all slots are busy.
    pub fn encode_feedback_readback(&mut self, encoder: &mut wgpu::CommandEncoder) {
        let Some(compacted) = self.feedback_compacted_buf.as_ref() else {
            return;
        };
        if self.feedback_card_index_map.is_empty() {
            return;
        }
        let Some(slot) = self
            .feedback_readback_ring
            .iter_mut()
            .find(|s| matches!(s.state, FeedbackReadbackSlotState::Free))
        else {
            return;
        };
        encoder.copy_buffer_to_buffer(compacted, 0, &slot.staging_buf, 0, SC_FEEDBACK_COMPACTED_BYTES);
        slot.frame_id = self.frame_counter;
        slot.card_index_map.clear();
        slot.card_index_map
            .extend_from_slice(&self.feedback_card_index_map);
        slot.state = FeedbackReadbackSlotState::Copied;
    }

    /// Initiates async `map_async(Read)` on any feedback readback slot copied in the just-submitted
    /// command buffer(s). Must be called right after `queue.submit(...)`.
    pub fn after_feedback_submit(&mut self) {
        for slot in &mut self.feedback_readback_ring {
            if matches!(slot.state, FeedbackReadbackSlotState::Copied) {
                let flag = Arc::new(AtomicU8::new(0));
                let flag_cb = Arc::clone(&flag);
                slot.staging_buf
                    .slice(..)
                    .map_async(wgpu::MapMode::Read, move |res| {
                        flag_cb.store(if res.is_ok() { 1 } else { 2 }, Ordering::Release);
                    });
                slot.state = FeedbackReadbackSlotState::Mapping(flag);
            }
        }
    }

    /// Non-blocking poll of the 4-slot feedback readback ring (UE 5.9.0 `LumenSurfaceCacheFeedback.cpp:150-165`):
    /// drains all completed readbacks, retains ONLY the newest ready frame, and returns its decoded
    /// entries plus that frame's `card_index_map`.
    fn consume_latest_feedback_readback(
        &mut self,
        device: &wgpu::Device,
    ) -> Option<(u32, Vec<DecodedFeedbackEntry>, Vec<(CardOwner, usize)>)> {
        if self.feedback_readback_ring.is_empty() {
            return None;
        }
        let _ = device.poll(wgpu::PollType::Poll);
        let mut best_slot: Option<usize> = None;
        let mut best_frame: u64 = 0;
        let mut ready_indices: Vec<usize> = Vec::new();
        for (i, slot) in self.feedback_readback_ring.iter_mut().enumerate() {
            let status = match &slot.state {
                FeedbackReadbackSlotState::Mapping(flag) => flag.load(Ordering::Acquire),
                _ => 0,
            };
            if status == 1 {
                ready_indices.push(i);
                if best_slot.is_none() || slot.frame_id >= best_frame {
                    best_slot = Some(i);
                    best_frame = slot.frame_id;
                }
            } else if status == 2 {
                slot.state = FeedbackReadbackSlotState::Free;
                slot.card_index_map.clear();
            }
        }
        let mut result = None;
        for idx in ready_indices {
            let slot = &mut self.feedback_readback_ring[idx];
            if Some(idx) == best_slot {
                if let Ok(mapped) = slot.staging_buf.slice(..).get_mapped_range() {
                    let words: Vec<u32> = mapped
                        .chunks_exact(4)
                        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                        .collect();
                    drop(mapped);
                    let (raw_total, entries) = decode_feedback_compacted(&words);
                    let map = std::mem::take(&mut slot.card_index_map);
                    result = Some((raw_total, entries, map));
                }
            } else {
                slot.card_index_map.clear();
            }
            slot.staging_buf.unmap();
            slot.state = FeedbackReadbackSlotState::Free;
        }
        result
    }

    fn alloc_page_state_slot(&mut self) -> u32 {
        let slot = if let Some(reused) = self.free_page_state_slots.pop() {
            reused
        } else {
            let s = self.next_page_state_slot;
            self.next_page_state_slot = self.next_page_state_slot.saturating_add(1);
            s
        };
        self.dirty_page_state_slots.push(slot);
        slot
    }

    fn free_page_state_slot(&mut self, slot: u32) {
        self.free_page_state_slots.push(slot);
    }

    pub fn dispose(&mut self) {
        self.resident_by_object.clear();
        self.row_to_mesh_cards.clear();
        self.prev_row_to_mesh_cards.clear();
        self.pending_captures.clear();
        self.allocator.reset();
        self.capture_allocator.reset();
        self.mesh_cards_buf = None;
        self.cards_buf = None;
        self.card_pages_buf = None;
        self.page_table_buf = None;
        self.params_buf = None;
        self.page_state_buf = None;
        self.page_state_capacity = 0;
        self.next_page_state_slot = 0;
        self.free_page_state_slots.clear();
        self.dirty_page_state_slots.clear();
        self.last_light_hash = 0;
        self.last_skin_joints_gen = 0;
        self.current_cached_pre_exposure = 1.0;
        self.exposure_epoch_recaches = 0;
        self.lighting_storage_specialized_gen = 0;
        self.skinned_card_shaders.clear();
        self.atlases = None;
        self.evictable_page_heap.clear();
        self.unlocked_hires_heap.clear();
        self.feedback_raw_buf = None;
        self.feedback_compacted_buf = None;
        for slot in &mut self.feedback_readback_ring {
            if matches!(slot.state, FeedbackReadbackSlotState::Mapping(_)) {
                slot.staging_buf.unmap();
            }
        }
        self.feedback_readback_ring.clear();
        self.feedback_card_index_map.clear();
    }

    fn reset_residency_for_atlas_epoch(&mut self, frame_batch: &mut FrameBatchState) {
        self.resident_by_object.clear();
        self.evictable_page_heap.clear();
        self.unlocked_hires_heap.clear();
        self.feedback_card_index_map.clear();
        self.next_page_state_slot = 0;
        self.free_page_state_slots.clear();
        self.dirty_page_state_slots.clear();
        if let Some(old_page_state) = self.page_state_buf.take() {
            frame_batch.defer_or_destroy_buffer(old_page_state);
        }
        self.page_state_capacity = 0;
        self.allocator.reset();
    }

    fn ensure_atlases(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        requested_atlas_size: u32,
        cached_pre_exposure: f32,
        caps: SurfaceCacheFormatCaps,
        frame_batch: &mut FrameBatchState,
    ) -> bool {
        let clamped = requested_atlas_size
            .clamp(SC_MIN_ATLAS_SIZE, SC_MAX_ATLAS_SIZE)
            .div_ceil(SC_PHYSICAL_PAGE_SIZE)
            * SC_PHYSICAL_PAGE_SIZE;
        let pre_exp = if cached_pre_exposure.is_finite() && cached_pre_exposure > 1e-6 {
            cached_pre_exposure
        } else {
            1.0
        };
        let lighting_format = if caps.rg11b10_storage {
            wgpu::TextureFormat::Rg11b10Ufloat
        } else {
            wgpu::TextureFormat::Rgba16Float
        };
        if let Some(ref a) = self.atlases {
            let same_layout = a.atlas_size == clamped
                && a.bc_compression == caps.bc_compression
                && a.lighting_format == lighting_format;
            if same_layout {
                let exposure_changed =
                    (pre_exp / self.current_cached_pre_exposure.max(1e-6) - 1.0).abs() > 1e-3;
                if exposure_changed {
                    // UE 5.9.0 LumenScene.cpp:1586-1595: recache all cards on exposure epoch change.
                    self.current_cached_pre_exposure = pre_exp;
                    self.exposure_epoch_recaches = self.exposure_epoch_recaches.saturating_add(1);
                    self.reset_residency_for_atlas_epoch(frame_batch);
                    if let Some(ref atlases) = self.atlases {
                        atlases.clear_persistent(device, queue, frame_batch);
                    }
                    return true;
                }
                return false;
            }
        }
        // Reallocate atlas cleanly on first use, size change, or format/compression mode change.
        self.current_cached_pre_exposure = pre_exp;
        self.reset_residency_for_atlas_epoch(frame_batch);
        if let Some(old_atlases) = self.atlases.take() {
            old_atlases.retire(frame_batch);
        }
        self.atlas_size = clamped;
        self.allocator = SurfaceCacheAllocator::new(clamped, clamped);

        let albedo_format = if caps.bc_compression {
            wgpu::TextureFormat::Bc7RgbaUnorm
        } else {
            wgpu::TextureFormat::Rgba8Unorm
        };
        let normal_format = if caps.bc_compression {
            wgpu::TextureFormat::Bc5RgUnorm
        } else {
            wgpu::TextureFormat::Rg8Unorm
        };
        let emissive_format = if caps.bc_compression {
            wgpu::TextureFormat::Bc6hRgbUfloat
        } else if caps.rg11b10_renderable {
            wgpu::TextureFormat::Rg11b10Ufloat
        } else {
            wgpu::TextureFormat::Rgba16Float
        };
        let renderable_usage = wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC;
        let gbuf_usage = if caps.bc_compression {
            wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC
        } else {
            renderable_usage
        };
        let lighting_usage = renderable_usage | wgpu::TextureUsages::STORAGE_BINDING;
        let extent = wgpu::Extent3d {
            width: clamped,
            height: clamped,
            depth_or_array_layers: 1,
        };
        let make_atlas = |label: &str, format: wgpu::TextureFormat, usage: wgpu::TextureUsages| {
            let tex = create_traceable_texture(
                device,
                &wgpu::TextureDescriptor {
                    label: Some(label),
                    size: extent,
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage,
                    view_formats: &[],
                },
            );
            let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
            (tex, view)
        };
        let (depth_tex, depth_view) = make_atlas(
            "kernel.sc.depth_atlas",
            wgpu::TextureFormat::R16Float,
            renderable_usage,
        );
        let (albedo_tex, albedo_view) =
            make_atlas("kernel.sc.albedo_atlas", albedo_format, gbuf_usage);
        let (normal_tex, normal_view) =
            make_atlas("kernel.sc.normal_atlas", normal_format, gbuf_usage);
        let (emissive_tex, emissive_view) =
            make_atlas("kernel.sc.emissive_atlas", emissive_format, gbuf_usage);
        let (direct_tex, direct_view) =
            make_atlas("kernel.sc.direct_atlas", lighting_format, lighting_usage);
        let (indirect_tex, indirect_view) = make_atlas(
            "kernel.sc.indirect_atlas",
            lighting_format,
            lighting_usage,
        );
        let (final_tex, final_view) =
            make_atlas("kernel.sc.final_atlas", lighting_format, lighting_usage);
        let tiles_per_axis = (clamped / 8).max(1) as u64;
        // UE 5.9.0 `LUMEN_CARD_TILE_SHADOW_DOWNSAMPLE_FACTOR_DWORDS = 8` (256 lights per 8x8 tile).
        let tile_ds_bytes = (tiles_per_axis * tiles_per_axis * 32).max(32);
        let tile_shadow_ds_buf = create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.sc.tile_shadow_ds"),
                size: tile_ds_bytes,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );

        let cap_extent = wgpu::Extent3d {
            width: SC_CAPTURE_ATLAS_SIZE,
            height: SC_CAPTURE_ATLAS_SIZE,
            depth_or_array_layers: 1,
        };
        let cap_usage = wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::COPY_SRC;
        let make_cap = |label: &str, format: wgpu::TextureFormat| {
            let tex = create_traceable_texture(
                device,
                &wgpu::TextureDescriptor {
                    label: Some(label),
                    size: cap_extent,
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: cap_usage,
                    view_formats: &[],
                },
            );
            let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
            (tex, view)
        };
        let (cap_albedo_tex, cap_albedo_view) =
            make_cap("kernel.sc.cap_albedo", wgpu::TextureFormat::Rgba8Unorm);
        let (cap_normal_tex, cap_normal_view) =
            make_cap("kernel.sc.cap_normal", wgpu::TextureFormat::Rgba8Unorm);
        let (cap_emissive_tex, cap_emissive_view) =
            make_cap("kernel.sc.cap_emissive", wgpu::TextureFormat::Rgba16Float);
        let (cap_depth_tex, cap_depth_view) =
            make_cap("kernel.sc.cap_depth", wgpu::TextureFormat::Depth32Float);
        let (cap_direct_tex, cap_direct_view) = make_cap("kernel.sc.cap_direct", lighting_format);
        let (cap_indirect_tex, cap_indirect_view) =
            make_cap("kernel.sc.cap_indirect", lighting_format);

        let atlases = SurfaceCacheAtlases {
            atlas_size: clamped,
            albedo_format,
            normal_format,
            emissive_format,
            lighting_format,
            bc_compression: caps.bc_compression,
            _depth_tex: depth_tex,
            depth_view,
            albedo_tex,
            albedo_view,
            normal_tex,
            normal_view,
            emissive_tex,
            emissive_view,
            _direct_tex: direct_tex,
            direct_view,
            _indirect_tex: indirect_tex,
            indirect_view,
            _final_tex: final_tex,
            final_view,
            tile_shadow_ds_buf,
            _cap_albedo_tex: cap_albedo_tex,
            cap_albedo_view,
            _cap_normal_tex: cap_normal_tex,
            cap_normal_view,
            _cap_emissive_tex: cap_emissive_tex,
            cap_emissive_view,
            _cap_depth_tex: cap_depth_tex,
            cap_depth_view,
            _cap_direct_tex: cap_direct_tex,
            cap_direct_view,
            _cap_indirect_tex: cap_indirect_tex,
            cap_indirect_view,
            copy_pipeline: None,
            copy_depth_pipeline: None,
            copy_lighting_pipeline: None,
            copy_bgl: None,
            copy_quads_buf: None,
            copy_quads_bg: None,
            resample_pipeline: None,
            resample_bgl: None,
            resample_quads_buf: None,
            resample_sources_buf: None,
            resample_bg: None,
            bc_compress_pipeline: None,
            bc_compress_bgl: None,
            bc_compress_bg: None,
            bc_albedo_buf: None,
            bc_normal_buf: None,
            bc_emissive_buf: None,
            bc_params_buf: None,
            capture_view_buf: None,
            capture_view_bg: None,
            capture_rows_buf: None,
            capture_rows_bg: None,
        };
        atlases.clear_persistent(device, queue, frame_batch);
        self.atlases = Some(atlases);
        true
    }

    fn free_card_locked_pages(&mut self, card: &mut ResidentCard) {
        for p in card.pages.drain(..) {
            self.allocator.free(p.rect);
            self.free_page_state_slot(p.state_slot);
        }
        card.size_in_pages_x = 0;
        card.size_in_pages_y = 0;
        card.is_visible = false;
        card.desired_locked_res_level_on_last_alloc = 0;
        card.allocated_res_level = 0;
    }

    fn free_card_hires_pages(&mut self, card: &mut ResidentCard) {
        for p in card.hires_pages.drain(..) {
            self.allocator.free(p.rect);
            self.free_page_state_slot(p.state_slot);
        }
        card.hires_res_level = 0;
        card.hires_size_in_pages_x = 0;
        card.hires_size_in_pages_y = 0;
        card.hires_page_table_offset = u32::MAX;
    }

    fn free_card_pages(&mut self, card: &mut ResidentCard) {
        self.free_card_locked_pages(card);
        self.free_card_hires_pages(card);
    }

    fn free_mesh_cards_pages(&mut self, removed: &ResidentMeshCards) {
        for card in &removed.cards {
            for p in card.pages.iter().chain(card.hires_pages.iter()) {
                self.allocator.free(p.rect);
                self.free_page_state_slot(p.state_slot);
            }
        }
    }

    /// Evicts the oldest stale unlocked hi-res page (`MaxFramesSinceLastUsed = 256`, UE 5.9.0
    /// `FLumenSceneData::EvictOldestAllocation`). Leaves the locked low-res mip 100% resident
    /// so hi-res eviction seamlessly falls back to locked low-res with ZERO black holes!
    fn evict_oldest_stale_hires_page(&mut self, max_frames_since_last_used: u64) -> bool {
        let cur_frame = self.frame_counter;
        while let Some(&Reverse((recorded_frame, oid, card_idx, state_slot))) =
            self.unlocked_hires_heap.peek()
        {
            if recorded_frame.saturating_add(max_frames_since_last_used) > cur_frame {
                return false;
            }
            self.unlocked_hires_heap.pop();
            let Some(mc) = self.resident_by_object.get_mut(&oid) else {
                continue;
            };
            let Some(card) = mc.cards.get_mut(card_idx) else {
                continue;
            };
            let Some(pos) = card
                .hires_pages
                .iter()
                .position(|p| p.state_slot == state_slot)
            else {
                continue;
            };
            let actual_last_used = card.hires_pages[pos].last_used_frame;
            if actual_last_used > recorded_frame {
                self.unlocked_hires_heap.push(Reverse((
                    actual_last_used,
                    oid,
                    card_idx,
                    state_slot,
                )));
                continue;
            }
            if actual_last_used.saturating_add(max_frames_since_last_used) > cur_frame {
                self.unlocked_hires_heap.push(Reverse((
                    actual_last_used,
                    oid,
                    card_idx,
                    state_slot,
                )));
                return false;
            }
            let evicted = card.hires_pages.swap_remove(pos);
            if card.hires_pages.is_empty() {
                card.hires_res_level = 0;
                card.hires_size_in_pages_x = 0;
                card.hires_size_in_pages_y = 0;
                card.hires_page_table_offset = u32::MAX;
            }
            self.allocator.free(evicted.rect);
            self.free_page_state_slot(evicted.state_slot);
            return true;
        }
        false
    }

    /// Per-page LRU eviction strictly respecting `MaxFramesSinceLastUsed` retention guard,
    /// mirroring UE 5.9.0 `FLumenSceneData::EvictOldestAllocation` (`LumenScene.cpp:2154-2177`).
    /// Never evicts pages touched within the last `max_frames_since_last_used` frames.
    fn evict_oldest_stale_page(&mut self, max_frames_since_last_used: u64) -> bool {
        let cur_frame = self.frame_counter;
        while let Some(&Reverse((recorded_frame, oid, card_idx, state_slot))) =
            self.evictable_page_heap.peek()
        {
            if recorded_frame.saturating_add(max_frames_since_last_used) > cur_frame {
                // Min-heap top is still within retention window; nothing older exists.
                return false;
            }
            self.evictable_page_heap.pop();

            let Some(mc) = self.resident_by_object.get_mut(&oid) else {
                continue;
            };
            let Some(card) = mc.cards.get_mut(card_idx) else {
                continue;
            };
            let Some(pos) = card.pages.iter().position(|p| p.state_slot == state_slot) else {
                continue;
            };
            let actual_last_used = card.pages[pos].last_used_frame;
            if actual_last_used > recorded_frame {
                // Page was touched more recently; re-insert with updated key and keep searching.
                self.evictable_page_heap.push(Reverse((
                    actual_last_used,
                    oid,
                    card_idx,
                    state_slot,
                )));
                continue;
            }
            if actual_last_used.saturating_add(max_frames_since_last_used) > cur_frame {
                self.evictable_page_heap.push(Reverse((
                    actual_last_used,
                    oid,
                    card_idx,
                    state_slot,
                )));
                return false;
            }

            let evicted = card.pages.swap_remove(pos);
            // Reset desired res level even on partial eviction of a multi-page card so a future
            // visible frame cleanly re-requests and restores all quadrants instead of keeping a hole.
            card.desired_locked_res_level_on_last_alloc = 0;
            if card.pages.is_empty() {
                card.size_in_pages_x = 0;
                card.size_in_pages_y = 0;
                card.is_visible = false;
                card.allocated_res_level = 0;
            }
            self.allocator.free(evicted.rect);
            self.free_page_state_slot(evicted.state_slot);
            return true;
        }
        false
    }

    /// Allocates a single sparse hi-res page `(local_px, local_py)` on top of an already-resident
    /// locked low-res mip, preserving locked low-res fallback and attaching resample sources.
    fn alloc_sparse_hires_page(
        &mut self,
        oid: CardOwner,
        card_local_idx: usize,
        desired_res: u32,
        local_px: u32,
        local_py: u32,
        frame: u64,
        evicted_pages: &mut u32,
    ) -> bool {
        let Some((bias_x, bias_y, locked_res)) = self
            .resident_by_object
            .get(&oid)
            .and_then(|mc| mc.cards.get(card_local_idx))
            .map(|c| (c.res_level_bias_x, c.res_level_bias_y, c.allocated_res_level))
        else {
            return false;
        };
        if desired_res <= locked_res {
            return false;
        }
        let (res_x, res_y, pages_x, pages_y, page_w, page_h) =
            compute_mip_desc(desired_res, bias_x, bias_y);
        let px = local_px.min(pages_x.saturating_sub(1));
        let py = local_py.min(pages_y.saturating_sub(1));
        let mut can_alloc = self.allocator.can_alloc_card(1, 1, page_w, page_h);
        while !can_alloc {
            if self.evict_oldest_stale_hires_page(SC_HIRES_EVICT_MAX_FRAMES_SINCE_LAST_USED)
                || self.evict_oldest_stale_page(SC_LOCKED_EVICT_MAX_FRAMES_SINCE_LAST_USED)
            {
                *evicted_pages += 1;
                can_alloc = self.allocator.can_alloc_card(1, 1, page_w, page_h);
            } else {
                break;
            }
        }
        if !can_alloc || !self.capture_allocator.can_alloc_card(1, 1, page_w, page_h) {
            return false;
        }
        let Some(mut mc) = self.resident_by_object.remove(&oid) else {
            return false;
        };
        let mut upgraded = false;
        if let Some(card) = mc.cards.get_mut(card_local_idx) {
            // If card's sparse hi-res level changed, drop old hi-res pages (locked mip stays intact!).
            if card.hires_res_level != 0 && card.hires_res_level != desired_res {
                self.free_card_hires_pages(card);
            }
            if let Some(existing) = card
                .hires_pages
                .iter_mut()
                .find(|p| p.local_page_x == px && p.local_page_y == py)
            {
                existing.last_used_frame = frame;
                self.resident_by_object.insert(oid, mc);
                return false;
            }
            if let (Some(phys_rect), Some(cap_rect)) = (
                self.allocator.alloc(page_w, page_h),
                self.capture_allocator.alloc(page_w, page_h),
            ) {
                let resample_sources = collect_resample_sources(&card.pages);
                let state_slot = self.alloc_page_state_slot();
                let card_uv_rect = compute_card_uv_rect(px, py, pages_x, pages_y);
                card.hires_pages.push(ResidentPage {
                    rect: phys_rect,
                    card_uv_rect,
                    local_page_x: px,
                    local_page_y: py,
                    res_level_x: res_x,
                    res_level_y: res_y,
                    needs_capture: false,
                    has_valid_capture: true,
                    pending_capture_rect: Some(cap_rect),
                    pending_is_recapture: false,
                    pending_resample_sources: resample_sources,
                    last_used_frame: frame,
                    gpu_page_index: 0,
                    state_slot,
                });
                card.hires_res_level = desired_res;
                card.hires_size_in_pages_x = pages_x;
                card.hires_size_in_pages_y = pages_y;
                self.unlocked_hires_heap
                    .push(Reverse((frame, oid, card_local_idx, state_slot)));
                upgraded = true;
            }
        }
        self.resident_by_object.insert(oid, mc);
        upgraded
    }

    /// Schedules in-place recaptures for dirty locked and sparse hi-res pages on one card.
    fn schedule_card_recapture(
        &mut self,
        oid: CardOwner,
        card_local_idx: usize,
        max_captures: u32,
        scheduled_capture_pages: &mut u32,
    ) {
        let Some(mc) = self.resident_by_object.get_mut(&oid) else {
            return;
        };
        let Some(card) = mc.cards.get_mut(card_local_idx) else {
            return;
        };
        for page in card.pages.iter_mut().chain(card.hires_pages.iter_mut()) {
            if !page.needs_capture || *scheduled_capture_pages >= max_captures {
                continue;
            }
            if let Some(cap_rect) = self.capture_allocator.alloc(page.rect.w, page.rect.h) {
                page.needs_capture = false;
                page.pending_capture_rect = Some(cap_rect);
                page.pending_is_recapture = page.has_valid_capture;
                page.has_valid_capture = true;
                *scheduled_capture_pages += 1;
            }
        }
    }

    /// Allocates or reallocates a card's always-resident locked low-res mip, capturing previous
    /// valid page rects for UE `ResampleLightingHistory` (`LumenSceneLighting.usf:735-859`).
    fn alloc_locked_card_mip(
        &mut self,
        sreq: SurfaceCacheRequest,
        frame: u64,
        evicted_pages: &mut u32,
        downgraded_cards: &mut u32,
        scheduled_capture_pages: &mut u32,
    ) {
        let Some((bias_x, bias_y, old_allocated_res, reusable_full)) = self
            .resident_by_object
            .get(&sreq.oid)
            .and_then(|mc| mc.cards.get(sreq.card_local_idx))
            .map(|c| {
                let reusable = c
                    .pages
                    .iter()
                    .filter(|p| self.allocator.releases_full_page(p.rect))
                    .count() as u32;
                (c.res_level_bias_x, c.res_level_bias_y, c.allocated_res_level, reusable)
            })
        else {
            return;
        };
        let mut new_locked_res = sreq.res_level;
        let mut mip = compute_mip_desc(new_locked_res, bias_x, bias_y);
        let mut can_alloc = self.allocator.can_alloc_card(mip.2, mip.3, mip.4, mip.5);
        if !can_alloc && new_locked_res < old_allocated_res {
            can_alloc = self.allocator.free_full_pages() + reusable_full >= mip.2 * mip.3;
        }
        while !can_alloc {
            if self.evict_oldest_stale_hires_page(SC_HIRES_EVICT_MAX_FRAMES_SINCE_LAST_USED)
                || self.evict_oldest_stale_page(SC_LOCKED_EVICT_MAX_FRAMES_SINCE_LAST_USED)
            {
                *evicted_pages += 1;
                can_alloc = self.allocator.can_alloc_card(mip.2, mip.3, mip.4, mip.5);
            } else {
                break;
            }
        }
        while !can_alloc && new_locked_res > SC_MIN_RES_LEVEL {
            new_locked_res -= 1;
            mip = compute_mip_desc(new_locked_res, bias_x, bias_y);
            can_alloc = self.allocator.can_alloc_card(mip.2, mip.3, mip.4, mip.5);
        }
        let (res_x, res_y, pages_x, pages_y, page_w, page_h) = mip;
        if !can_alloc
            || !self
                .capture_allocator
                .can_alloc_card(pages_x, pages_y, page_w, page_h)
        {
            return;
        }
        let Some(mut mc) = self.resident_by_object.remove(&sreq.oid) else {
            return;
        };
        if let Some(card) = mc.cards.get_mut(sreq.card_local_idx) {
            let old_resample_sources = collect_resample_sources(&card.pages);
            // Preserve valid GPU `s_page_state` slots across locked mip reallocations (mirroring
            // UE 5.9.0 `ResampleLightingHistory` preserving `RadiosityNumFramesAccumulated`) while
            // still releasing physical atlas rects up front so downgrades can reuse their own space.
            let mut reusable_state_slots: Vec<u32> = Vec::with_capacity(card.pages.len());
            for p in card.pages.drain(..) {
                self.allocator.free(p.rect);
                if p.has_valid_capture {
                    reusable_state_slots.push(p.state_slot);
                } else {
                    self.free_page_state_slot(p.state_slot);
                }
            }
            card.size_in_pages_x = 0;
            card.size_in_pages_y = 0;
            card.is_visible = false;
            card.desired_locked_res_level_on_last_alloc = 0;
            card.allocated_res_level = 0;
            let mut new_pages = Vec::with_capacity((pages_x * pages_y) as usize);
            let mut all_ok = true;
            'alloc: for py in 0..pages_y {
                for px in 0..pages_x {
                    let (Some(phys_rect), Some(cap_rect)) = (
                        self.allocator.alloc(page_w, page_h),
                        self.capture_allocator.alloc(page_w, page_h),
                    ) else {
                        all_ok = false;
                        break 'alloc;
                    };
                    let state_slot = reusable_state_slots
                        .pop()
                        .unwrap_or_else(|| self.alloc_page_state_slot());
                    new_pages.push(ResidentPage {
                        rect: phys_rect,
                        card_uv_rect: compute_card_uv_rect(px, py, pages_x, pages_y),
                        local_page_x: px,
                        local_page_y: py,
                        res_level_x: res_x,
                        res_level_y: res_y,
                        needs_capture: false,
                        has_valid_capture: true,
                        pending_capture_rect: Some(cap_rect),
                        pending_is_recapture: false,
                        pending_resample_sources: old_resample_sources.clone(),
                        last_used_frame: frame,
                        gpu_page_index: 0,
                        state_slot,
                    });
                }
            }
            for leftover_slot in reusable_state_slots {
                self.free_page_state_slot(leftover_slot);
            }
            if all_ok {
                *scheduled_capture_pages += new_pages.len() as u32;
                for p in &new_pages {
                    self.evictable_page_heap.push(Reverse((
                        frame,
                        sreq.oid,
                        sreq.card_local_idx,
                        p.state_slot,
                    )));
                }
                card.pages = new_pages;
                card.size_in_pages_x = pages_x;
                card.size_in_pages_y = pages_y;
                card.is_visible = true;
                card.desired_locked_res_level_on_last_alloc = sreq.res_level;
                card.allocated_res_level = new_locked_res;
                if new_locked_res < sreq.res_level {
                    *downgraded_cards += 1;
                }
                if !card.hires_pages.is_empty() && new_locked_res >= card.hires_res_level {
                    self.free_card_hires_pages(card);
                }
            } else {
                for p in new_pages {
                    self.allocator.free(p.rect);
                    if let Some(cr) = p.pending_capture_rect {
                        self.capture_allocator.free(cr);
                    }
                    self.free_page_state_slot(p.state_slot);
                }
            }
        }
        self.resident_by_object.insert(sreq.oid, mc);
    }

    /// Stages MeshCards, runs physical page allocation/eviction, builds flattened PageTable and
    /// schedules dirty pages for ortho capture. Returns `true` if any GPU resource was reallocated
    /// (requiring frame bind-group cache invalidation).
    pub(crate) fn stage_from_scene(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        meshes: &SlotVec<NativeMesh>,
        scene: &RetainedRenderScene,
        req: &SurfaceCachePrepareRequest,
        cull_mask: u32,
        caps: SurfaceCacheFormatCaps,
        frame_batch: &mut FrameBatchState,
    ) -> bool {
        self.frame_counter = self.frame_counter.wrapping_add(1);
        let frame = self.frame_counter;
        let mut reallocated = self.ensure_atlases(
            device,
            queue,
            req.atlas_size,
            req.cached_pre_exposure,
            caps,
            frame_batch,
        );
        reallocated |= self.ensure_feedback_buffers(device);
        // Reset GPU raw feedback counter [0..8) before this frame's ray-tracing passes execute,
        // preserving command order inside multi-frame batches.
        if let Some(ref raw_buf) = self.feedback_raw_buf {
            if frame_batch.is_active() {
                let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("kernel.sc.feedback_raw.clear"),
                });
                enc.clear_buffer(raw_buf, 0, Some(8));
                frame_batch.submit_or_enqueue(queue, enc.finish(), std::iter::empty());
            } else {
                queue.write_buffer(raw_buf, 0, &[0u8; 8]);
            }
        }
        let latest_feedback = self.consume_latest_feedback_readback(device);

        let obj_count = scene.object_count();
        self.row_to_mesh_cards.clear();
        self.row_to_mesh_cards
            .resize(obj_count + scene.total_batch_instances as usize, SC_INVALID_MESH_CARDS);
        self.pending_captures.clear();
        self.capture_allocator.reset();

        // 1. Identify active rigid opaque/masked objects and retire removed objects immediately.
        let mut active_objects = HashMap::with_capacity(obj_count);
        for row in 0..obj_count {
            let flags = scene.obj_flags[row];
            if !obj_flags_participate_in_rt(flags)
                || (flags & OBJ_FLAG_TRANSPARENT) != 0
                || (scene.layer_masks[row] & cull_mask) == 0
            {
                continue;
            }
            if scene.skin_slots[row] != 0 && !self.should_generate_skeletal_mesh_cards() {
                continue;
            }
            let id = scene.object_ids[row];
            active_objects.insert(id, scene.instance_batches.get(&id));
        }

        let stale_ids: Vec<CardOwner> = self
            .resident_by_object
            .keys()
            .copied()
            .filter(|owner| match (active_objects.get(&owner.object_id), owner.member) {
                (Some(None), None) => false,
                (Some(Some(batch)), Some(index)) => index >= batch.count,
                _ => true,
            })
            .collect();
        for oid in stale_ids {
            if let Some(removed) = self.resident_by_object.remove(&oid) {
                self.free_mesh_cards_pages(&removed);
            }
        }

        // Detect dynamic scene light changes so direct lighting boosts refresh speed cleanly.
        let mut light_hash: u64 = 0xcbf2_9ce4_8422_2325 ^ (scene.lights.len() as u64);
        for l in &scene.lights {
            light_hash = (light_hash ^ u64::from(l.light_id)).wrapping_mul(0x0000_0100_0000_01b3);
            light_hash = (light_hash ^ u64::from(l.kind)).wrapping_mul(0x0000_0100_0000_01b3);
            light_hash = (light_hash ^ u64::from(l.cast_shadow)).wrapping_mul(0x0000_0100_0000_01b3);
            light_hash = (light_hash ^ u64::from(l.layer_mask)).wrapping_mul(0x0000_0100_0000_01b3);
            for &v in &[
                l.position[0],
                l.position[1],
                l.position[2],
                l.range,
                l.direction[0],
                l.direction[1],
                l.direction[2],
                l.intensity,
                l.indirect_lighting_intensity,
                l.color[0],
                l.color[1],
                l.color[2],
                l.outer_cone_cos,
            ] {
                light_hash =
                    (light_hash ^ u64::from(v.to_bits())).wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
        let mut lights_changed = light_hash != self.last_light_hash;
        self.last_light_hash = light_hash;

        // 2. Build / update ResidentMeshCards and allocate pages per object.
        for row in 0..obj_count {
            let object_id = scene.object_ids[row];
            let Some(&batch) = active_objects.get(&object_id) else {
                continue;
            };
            let mesh_id = scene.mesh_ids[row];
            let mat_id = scene.material_ids[row];
            let skin_slot = scene.skin_slots[row];
            let is_skinned = skin_slot != 0;
            let root = &scene.transforms[row];
            let sm_start = scene.submesh_start.get(row).copied().unwrap_or(0) as usize;
            let sm_count = scene.submesh_count.get(row).copied().unwrap_or(0) as usize;
            let mesh_ref = meshes.get(&mesh_id);
            let mesh_version = mesh_ref.map_or(0, |m| m.version);
            let mat_meta = scene.materials.get(mat_id).ok();
            let double_sided = mat_meta
                .map(|m| ((m.render_state_bits >> 3) & 3) == 0)
                .unwrap_or(false);
            let is_two_sided_foliage =
                mat_meta.is_some_and(|m| material_is_two_sided_foliage(&m.param_bytes));
            // UE 5.9.0 `SkeletalMeshSceneProxy.cpp:847-849` & `MeshCardRepresentationUtilities.cpp:912`:
            // skeletal meshes and two-sided foliage use 6 clean bounds cards (`SetCardsFromBounds`)
            // and mark `bMostlyTwoSided = true`.
            let mostly_two_sided = double_sided || is_two_sided_foliage || is_skinned;
            let raw_card_template = if is_skinned {
                None
            } else {
                mesh_ref
                    .and_then(|m| m.submesh_card_templates.as_deref())
                    .and_then(|tpls| {
                        if sm_count == 1 && sm_start < tpls.len() {
                            Some(&tpls[sm_start])
                        } else if sm_count == 0 && tpls.len() == 1 {
                            Some(&tpls[0])
                        } else {
                            None
                        }
                    })
                    .filter(|tpl| tpl.has_geometry && !tpl.cards.is_empty())
            };
            let card_template = if mostly_two_sided {
                None
            } else {
                raw_card_template
            };
            let used_card_template = card_template.is_some();
            let tight_bounds = if is_skinned {
                None
            } else {
                raw_card_template.map(|tpl| tpl.local_bounds).or_else(|| {
                    mesh_ref
                        .and_then(|m| m.submesh_local_bounds.as_deref())
                        .and_then(|bounds| {
                            if sm_count > 0 && sm_start < bounds.len() {
                                let end = (sm_start + sm_count).min(bounds.len());
                                let mut bmin = bounds[sm_start].0;
                                let mut bmax = bounds[sm_start].1;
                                for &(mn, mx) in &bounds[sm_start + 1..end] {
                                    for a in 0..3 {
                                        bmin[a] = bmin[a].min(mn[a]);
                                        bmax[a] = bmax[a].max(mx[a]);
                                    }
                                }
                                if bmin[0] <= bmax[0] && bmin[1] <= bmax[1] && bmin[2] <= bmax[2] {
                                    Some((bmin, bmax))
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        })
                })
            };
            let (local_min, local_max, used_tight_bounds) = match tight_bounds {
                Some((mn, mx)) => (mn, mx, true),
                None => (scene.local_aabb_min[row], scene.local_aabb_max[row], false),
            };
            let is_emissive_light_source = mat_meta.is_some_and(|m| {
                material_is_emissive_light_source(&m.param_bytes)
                    || req.custom_shader_by_queue.contains_key(&m.queue)
            });
            let (mat_struct_sig_base, mat_param_sig) = mat_meta.map_or((0u64, 0u64), |m| {
                let resolved_card_shader = req
                    .custom_shader_by_queue
                    .get(&m.queue)
                    .copied()
                    .unwrap_or(req.default_card_shader_id);
                let mut hs: u64 = 0xcbf2_9ce4_8422_2325;
                hs = (hs ^ u64::from(m.bind_group_generation)).wrapping_mul(0x0000_0100_0000_01b3);
                hs = (hs ^ u64::from(m.render_state_bits)).wrapping_mul(0x0000_0100_0000_01b3);
                hs = (hs ^ u64::from(m.queue)).wrapping_mul(0x0000_0100_0000_01b3);
                hs = (hs ^ u64::from(m.shader_program_id)).wrapping_mul(0x0000_0100_0000_01b3);
                hs = (hs ^ u64::from(resolved_card_shader)).wrapping_mul(0x0000_0100_0000_01b3);
                let mut hp: u64 = 0xcbf2_9ce4_8422_2325;
                for &b in &m.param_bytes {
                    hp = (hp ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3);
                }
                (hs, hp)
            });
            // Resolve shared mesh and material metadata once per parent. Only rigid
            // member worlds produce cards, never the spatial batch's parent transform.
            let worlds = batch
                .into_iter()
                .flat_map(|b| crate::scene_gpu::batch_worlds(root, b))
                .chain(batch.is_none().then_some(*root));
            for (index, world_m) in worlds.enumerate() {
                let oid = CardOwner { object_id, member: batch.map(|_| index as u32) };
                let mut mat_struct_sig = mat_struct_sig_base;
                if let Some(b) = batch {
                    // Match the per-member inputs of the group 2 object record.
                    for word in [
                        b.write_instance_index as u32, b.param_y.to_bits(), b.param_z.to_bits(),
                    ] {
                        mat_struct_sig = (mat_struct_sig ^ u64::from(word))
                            .wrapping_mul(0x0000_0100_0000_01b3);
                    }
                    if let Some(rgb) = b.colors.get(index) {
                        for channel in rgb {
                            mat_struct_sig = (mat_struct_sig ^ u64::from(channel.to_bits()))
                                .wrapping_mul(0x0000_0100_0000_01b3);
                        }
                    }
                }
                let c0 = [world_m[0], world_m[1], world_m[2]];
                let c1 = [world_m[4], world_m[5], world_m[6]];
                let c2 = [world_m[8], world_m[9], world_m[10]];
                let neg_det = dot3(cross3(c0, c1), c2) < 0.0;

                let lighting_channels = !batch
                    .map_or(scene.draw_params[row][5], |b| b.param_y)
                    .to_bits();
                let (basis, scale, _trans) = decompose_world_transform(&world_m);
                let local_center = [
                    0.5 * (local_min[0] + local_max[0]),
                    0.5 * (local_min[1] + local_max[1]),
                    0.5 * (local_min[2] + local_max[2]),
                ];
                let scaled_extent = [
                    (0.5 * (local_max[0] - local_min[0]).abs() * scale[0] + SC_CARD_Z_OFFSET_M)
                        .max(SC_CARD_MIN_EXTENT_M),
                    (0.5 * (local_max[1] - local_min[1]).abs() * scale[1] + SC_CARD_Z_OFFSET_M)
                        .max(SC_CARD_MIN_EXTENT_M),
                    (0.5 * (local_max[2] - local_min[2]).abs() * scale[2] + SC_CARD_Z_OFFSET_M)
                        .max(SC_CARD_MIN_EXTENT_M),
                ];
                let world_origin = [
                    world_m[12]
                        + world_m[0] * local_center[0]
                        + world_m[4] * local_center[1]
                        + world_m[8] * local_center[2],
                    world_m[13]
                        + world_m[1] * local_center[0]
                        + world_m[5] * local_center[1]
                        + world_m[9] * local_center[2],
                    world_m[14]
                        + world_m[2] * local_center[0]
                        + world_m[6] * local_center[1]
                        + world_m[10] * local_center[2],
                ];

                let tight_wmin = [
                    world_origin[0] - scaled_extent[0],
                    world_origin[1] - scaled_extent[1],
                    world_origin[2] - scaled_extent[2],
                ];
                let tight_wmax = [
                    world_origin[0] + scaled_extent[0],
                    world_origin[1] + scaled_extent[1],
                    world_origin[2] + scaled_extent[2],
                ];
                let is_far_field = (scene.obj_flags[row] & OBJ_FLAG_RAY_TRACING_FAR_FIELD) != 0;
                let max_card_dist = if is_far_field {
                    SC_FAR_FIELD_CARD_MAX_DIST_M
                } else {
                    SC_CARD_MAX_DIST_M
                };
                let viewer_dist = min_distance_views_to_box(
                    req.camera_pos,
                    &self.extra_camera_positions,
                    tight_wmin,
                    tight_wmax,
                )
                .max(SC_MIN_VIEWER_DIST_M);
                if viewer_dist > max_card_dist {
                    if let Some(removed) = self.resident_by_object.remove(&oid) {
                        self.free_mesh_cards_pages(&removed);
                    }
                    continue;
                }

                let needs_rebuild = match self.resident_by_object.get(&oid) {
                    Some(existing) => {
                        existing.scene_epoch != scene.epoch
                            || existing.submesh_range != (sm_start, sm_count)
                            || existing.mesh_id != mesh_id
                            || existing.mesh_version != mesh_version
                            || existing.skin_slot != skin_slot
                            || existing.material_id != mat_id
                            || existing.material_struct_sig != mat_struct_sig
                            || existing.mostly_two_sided != mostly_two_sided
                            || existing.is_emissive_light_source != is_emissive_light_source
                            || existing.used_tight_bounds != used_tight_bounds
                            || existing.used_card_template != used_card_template
                            || !approx_eq_mat4(&existing.world_matrix, &world_m)
                    }
                    None => true,
                };
                if !needs_rebuild {
                    if let Some(existing) = self.resident_by_object.get_mut(&oid) {
                        if existing.material_param_sig != mat_param_sig {
                            existing.material_param_sig = mat_param_sig;
                            existing.is_emissive_light_source = is_emissive_light_source;
                            for card in &mut existing.cards {
                                for page in card.pages.iter_mut().chain(card.hires_pages.iter_mut())
                                {
                                    page.needs_capture = true;
                                }
                            }
                        }
                    }
                }

                if needs_rebuild {
                    if let Some(old) = self.resident_by_object.remove(&oid) {
                        self.free_mesh_cards_pages(&old);
                    }
                    let mut entries: Vec<CardTemplateEntry> = Vec::with_capacity(12);
                    if let Some(tpl) = card_template {
                        for &e in &tpl.cards {
                            let mapped_dir = if neg_det && (e.dir_index == 4 || e.dir_index == 5) {
                                e.dir_index ^ 1
                            } else {
                                e.dir_index
                            };
                            entries.push(CardTemplateEntry {
                                dir_index: mapped_dir,
                                ..e
                            });
                        }
                    } else {
                        // UE 5.9.0 `SetCardsFromBounds`: used for skeletal meshes, two-sided
                        // foliage (`bMostlyTwoSided`), and fallback un-hydrated meshes.
                        entries.extend(build_cards_from_bounds(local_min, local_max));
                    }

                    let mut cards = Vec::with_capacity(entries.len().min(SC_MAX_CARDS_PER_MESH));
                    let mut card_lookup = [0u32; 6];
                    let sz_signed = if neg_det { -scale[2] } else { scale[2] };
                    for entry in entries.into_iter() {
                        if cards.len() >= SC_MAX_CARDS_PER_MESH {
                            break;
                        }
                        // UE 5.9.0 `LumenMeshCards.cpp:880-935`: cull sliver cards whose projected
                        // world-space face area falls below `MeshCardsMinSize` (`0.10m`, 0.2x emissive).
                        if !card_passes_min_size_cull(
                            entry.local_min,
                            entry.local_max,
                            entry.dir_index,
                            scale,
                            is_emissive_light_source,
                        ) {
                            continue;
                        }
                        let axis_frame = &CARD_AXIS_FRAMES[(entry.dir_index as usize).min(5)];
                        let c_center = [
                            0.5 * (entry.local_min[0] + entry.local_max[0]),
                            0.5 * (entry.local_min[1] + entry.local_max[1]),
                            0.5 * (entry.local_min[2] + entry.local_max[2]),
                        ];
                        let c_half = [
                            0.5 * (entry.local_max[0] - entry.local_min[0]).abs(),
                            0.5 * (entry.local_max[1] - entry.local_min[1]).abs(),
                            0.5 * (entry.local_max[2] - entry.local_min[2]).abs(),
                        ];
                        let pad = if entry.is_split_layer {
                            SC_CARD_SPLIT_Z_OFFSET_M
                        } else {
                            SC_CARD_Z_OFFSET_M
                        };
                        let mc_origin = [
                            (c_center[0] - local_center[0]) * scale[0],
                            (c_center[1] - local_center[1]) * scale[1],
                            (c_center[2] - local_center[2]) * sz_signed,
                        ];
                        let card_mc_extent = [
                            (c_half[0] * scale[0] + pad).max(SC_CARD_MIN_EXTENT_M),
                            (c_half[1] * scale[1] + pad).max(SC_CARD_MIN_EXTENT_M),
                            (c_half[2] * scale[2] + pad).max(SC_CARD_MIN_EXTENT_M),
                        ];
                        let card_world_origin = [
                            world_origin[0]
                                + basis[0][0] * mc_origin[0]
                                + basis[1][0] * mc_origin[1]
                                + basis[2][0] * mc_origin[2],
                            world_origin[1]
                                + basis[0][1] * mc_origin[0]
                                + basis[1][1] * mc_origin[1]
                                + basis[2][1] * mc_origin[2],
                            world_origin[2]
                                + basis[0][2] * mc_origin[0]
                                + basis[1][2] * mc_origin[1]
                                + basis[2][2] * mc_origin[2],
                        ];
                        let local_ext_raw =
                            shuffle_card_axes_abs(card_mc_extent, axis_frame.packed_axes);
                        let local_ext = [
                            local_ext_raw[0].max(SC_CARD_MIN_EXTENT_M),
                            local_ext_raw[1].max(SC_CARD_MIN_EXTENT_M),
                            local_ext_raw[2].max(SC_CARD_MIN_EXTENT_M),
                        ];
                        let raw_scaled_half = [
                            c_half[0] * scale[0],
                            c_half[1] * scale[1],
                            c_half[2] * scale[2],
                        ];
                        let raw_card_ext =
                            shuffle_card_axes_abs(raw_scaled_half, axis_frame.packed_axes);
                        let raw_max_extent = raw_card_ext[0]
                            .max(raw_card_ext[1])
                            .max(SC_CARD_MIN_EXTENT_M);
                        let (bias_x, bias_y) = compute_res_level_xy_bias(local_ext[0], local_ext[1]);

                        let wx = transform_dir(&basis, axis_frame.axis_x);
                        let wy = transform_dir(&basis, axis_frame.axis_y);
                        let wz = transform_dir(&basis, axis_frame.axis_z);
                        let local_card_idx = cards.len() as u32;
                        card_lookup[axis_frame.dir_index as usize] |= 1u32 << local_card_idx;
                        cards.push(ResidentCard {
                            dir_index: axis_frame.dir_index,
                            packed_axes: axis_frame.packed_axes,
                            mc_origin,
                            mc_extent: card_mc_extent,
                            local_extent: local_ext,
                            raw_max_extent,
                            world_origin: card_world_origin,
                            world_axis_x: wx,
                            world_axis_y: wy,
                            world_axis_z: wz,
                            res_level_bias_x: bias_x,
                            res_level_bias_y: bias_y,
                            size_in_pages_x: 0,
                            size_in_pages_y: 0,
                            page_table_offset: 0,
                            is_visible: false,
                            desired_locked_res_level_on_last_alloc: 0,
                            allocated_res_level: 0,
                            hires_res_level: 0,
                            hires_size_in_pages_x: 0,
                            hires_size_in_pages_y: 0,
                            hires_page_table_offset: u32::MAX,
                            card_viewer_dist: viewer_dist,
                            pages: Vec::new(),
                            hires_pages: Vec::new(),
                        });
                    }
                    if cards.is_empty() {
                        continue;
                    }
                    self.resident_by_object.insert(
                        oid,
                        ResidentMeshCards {
                            scene_epoch: scene.epoch,
                            submesh_range: (sm_start, sm_count),
                            scene_row: row as u32,
                            mesh_id,
                            mesh_version,
                            skin_slot,
                            material_id: mat_id,
                            material_struct_sig: mat_struct_sig,
                            material_param_sig: mat_param_sig,
                            world_matrix: world_m,
                            world_origin,
                            basis,
                            mostly_two_sided,
                            is_emissive_light_source,
                            is_far_field,
                            neg_det,
                            lighting_channels,
                            cards,
                            card_lookup,
                            last_seen_frame: frame,
                            viewer_dist,
                            used_tight_bounds,
                            used_card_template,
                            gpu_mesh_cards_index: SC_INVALID_MESH_CARDS,
                        },
                    );
                } else if let Some(existing) = self.resident_by_object.get_mut(&oid) {
                    if existing.lighting_channels != lighting_channels {
                        existing.lighting_channels = lighting_channels;
                        lights_changed = true;
                    }
                    existing.scene_row = row as u32;
                    existing.last_seen_frame = frame;
                    existing.viewer_dist = viewer_dist;
                    existing.is_emissive_light_source = is_emissive_light_source;
                    existing.is_far_field = is_far_field;
                }
            }
        }

        // 2b. UE 5.9.0 per-card visibility culling (`CardMinResolution = 4`, emissive `= 1`),
        //     `RemoveCardFromAtlas` for newly culled cards, and 16-bucket distance request
        //     collection (`LumenSceneRendering.cpp:950-1036`).
        let max_captures = if req.max_captures_per_frame == 0 {
            SC_DEFAULT_MAX_CAPTURES_PER_FRAME
        } else {
            req.max_captures_per_frame
        };
        let mut request_histogram = [0u32; SC_NUM_DISTANCE_BUCKETS];
        let mut all_requests: Vec<SurfaceCacheRequest> = Vec::new();
        let mut culled_cards = 0u32;
        let mut downgraded_cards = 0u32;
        let mut evicted_pages = 0u32;
        let mut feedback_requests_received = 0u32;
        let mut feedback_hires_upgrades = 0u32;
        let mut feedback_hires_downgrades = 0u32;

        let mut card_pages_to_free: Vec<(CardOwner, usize)> = Vec::new();
        let mut expired_hires_to_free: Vec<(PhysicalRect, u32)> = Vec::new();
        let atlas_size = self.atlas_size;
        let cam_pos = req.camera_pos;
        let extra_cams = self.extra_camera_positions.as_slice();
        let sc_scalability = self.scalability;
        for (&oid, mc) in self.resident_by_object.iter_mut() {
            let mat_queue = scene
                .materials
                .get(mc.material_id)
                .map_or(2000u16, |m| m.queue);
            let card_shader_id = req
                .custom_shader_by_queue
                .get(&mat_queue)
                .copied()
                .unwrap_or(req.default_card_shader_id);
            for (card_local_idx, card) in mc.cards.iter_mut().enumerate() {
                // World-space AABB half-extents of the oriented card OBB.
                let he = card.local_extent;
                let wx_h = card.world_axis_x[0].abs() * he[0]
                    + card.world_axis_y[0].abs() * he[1]
                    + card.world_axis_z[0].abs() * he[2];
                let wy_h = card.world_axis_x[1].abs() * he[0]
                    + card.world_axis_y[1].abs() * he[1]
                    + card.world_axis_z[1].abs() * he[2];
                let wz_h = card.world_axis_x[2].abs() * he[0]
                    + card.world_axis_y[2].abs() * he[1]
                    + card.world_axis_z[2].abs() * he[2];
                let cmin = [
                    card.world_origin[0] - wx_h,
                    card.world_origin[1] - wy_h,
                    card.world_origin[2] - wz_h,
                ];
                let cmax = [
                    card.world_origin[0] + wx_h,
                    card.world_origin[1] + wy_h,
                    card.world_origin[2] + wz_h,
                ];
                let card_dist = min_distance_views_to_box(cam_pos, extra_cams, cmin, cmax)
                    .max(SC_MIN_VIEWER_DIST_M);
                card.card_viewer_dist = card_dist;

                // UE 5.9.0 LumenSceneRendering.cpp:989-993: FarField cards always use constant
                // `FarFieldCardTexelDensity` (0.1 tex/m) across the entire [0, 400m] range.
                let (is_visible, res_level) = if mc.is_far_field {
                    evaluate_far_field_card_visibility_and_res_level_scaled(
                        card.raw_max_extent,
                        card_dist,
                        atlas_size,
                        sc_scalability,
                    )
                } else {
                    evaluate_card_visibility_and_res_level_scaled(
                        card.raw_max_extent,
                        card_dist,
                        atlas_size,
                        mc.is_emissive_light_source,
                        sc_scalability,
                        card.is_visible,
                        card.desired_locked_res_level_on_last_alloc,
                    )
                };

                if !is_visible {
                    culled_cards += 1;
                    if card.is_visible || !card.pages.is_empty() || !card.hires_pages.is_empty() {
                        card_pages_to_free.push((oid, card_local_idx));
                    }
                    continue;
                }

                // Visible card: touch locked low-res pages so they stay protected by LRU retention,
                // and independently expire stale sparse hi-res pages without touching locked mip!
                let mut has_dirty_recapture = false;
                for p in &mut card.pages {
                    p.last_used_frame = frame;
                    if p.needs_capture {
                        has_dirty_recapture = true;
                    }
                }
                let mut hi_idx = 0usize;
                while hi_idx < card.hires_pages.len() {
                    if frame.saturating_sub(card.hires_pages[hi_idx].last_used_frame)
                        > SC_HIRES_EVICT_MAX_FRAMES_SINCE_LAST_USED
                    {
                        let expired = card.hires_pages.swap_remove(hi_idx);
                        expired_hires_to_free.push((expired.rect, expired.state_slot));
                        feedback_hires_downgrades += 1;
                    } else {
                        if card.hires_pages[hi_idx].needs_capture {
                            has_dirty_recapture = true;
                        }
                        hi_idx += 1;
                    }
                }
                if card.hires_pages.is_empty() && card.hires_res_level != 0 {
                    card.hires_res_level = 0;
                    card.hires_size_in_pages_x = 0;
                    card.hires_size_in_pages_y = 0;
                    card.hires_page_table_offset = u32::MAX;
                }

                if card_shader_id == 0 {
                    continue;
                }

                let needs_locked_alloc = !card.is_visible
                    || card.pages.is_empty()
                    || card.desired_locked_res_level_on_last_alloc != res_level;

                if needs_locked_alloc {
                    let mut req_dist = card_dist;
                    if card.is_visible
                        && !card.pages.is_empty()
                        && card.desired_locked_res_level_on_last_alloc != res_level
                    {
                        // UE 5.9.0 LumenSceneRendering.cpp:1017-1024: prioritize newly visible
                        // cards ahead of incremental resolution reallocations (+25m penalty).
                        let delta = card
                            .desired_locked_res_level_on_last_alloc
                            .abs_diff(res_level) as f32;
                        req_dist += (1.0 - ((delta + 1.0) / 3.0).clamp(0.0, 1.0))
                            * SC_REALLOC_DISTANCE_PENALTY_M;
                    }
                    let distance_bin = get_mesh_card_distance_bin(req_dist);
                    request_histogram[distance_bin] += 1;
                    all_requests.push(SurfaceCacheRequest {
                        oid,
                        card_local_idx,
                        res_level,
                        local_page_xy: None,
                        distance_bin,
                        req_distance_m: req_dist,
                        is_recapture: false,
                        is_hires_feedback: false,
                    });
                } else if has_dirty_recapture {
                    // Place material/animated recaptures behind locked new allocations (+25m penalty)
                    // so continuous time-driven custom surfaces never starve camera-movement cards.
                    let req_dist = card_dist + SC_REALLOC_DISTANCE_PENALTY_M;
                    let distance_bin = get_mesh_card_distance_bin(req_dist);
                    request_histogram[distance_bin] += 1;
                    all_requests.push(SurfaceCacheRequest {
                        oid,
                        card_local_idx,
                        res_level,
                        local_page_xy: None,
                        distance_bin,
                        req_distance_m: req_dist,
                        is_recapture: true,
                        is_hires_feedback: false,
                    });
                }
            }
        }

        for (rect, slot) in expired_hires_to_free {
            self.allocator.free(rect);
            self.free_page_state_slot(slot);
        }

        // Remove hidden cards before merging delayed feedback (LumenSceneRendering.cpp:1750-1756).
        // A readback from the previous view must not request new pages for a culled card.
        for (oid, card_local_idx) in card_pages_to_free {
            if let Some(mut mc) = self.resident_by_object.remove(&oid) {
                if let Some(card) = mc.cards.get_mut(card_local_idx) {
                    self.free_card_pages(card);
                }
                self.resident_by_object.insert(oid, mc);
            }
        }

        // Merge GPU Surface Cache Feedback sparse per-page hi-res upgrade requests
        // (`LumenSurfaceCacheFeedback.cpp:350-379`), preserving `(local_px, local_py)`.
        if let Some((raw_total, fb_entries, fb_card_map)) = latest_feedback {
            let mut per_page_fb: HashMap<(CardOwner, usize, u32, u32, u32), u32> = HashMap::new();
            for e in fb_entries {
                if e.hits <= SC_FEEDBACK_MIN_PAGE_HITS {
                    continue;
                }
                let Some(&(oid, card_local_idx)) = fb_card_map.get(e.card_idx as usize) else {
                    continue;
                };
                let key = (oid, card_local_idx, e.desired_res_level, e.local_px, e.local_py);
                let hits_acc = per_page_fb.entry(key).or_insert(0);
                *hits_acc = hits_acc.saturating_add(e.hits);
            }
            let max_res_for_atlas = (atlas_size.min(self.scalability.card_max_resolution))
                .trailing_zeros()
                .clamp(SC_MIN_RES_LEVEL, SC_MAX_RES_LEVEL);
            for ((oid, card_local_idx, desired_res, local_px, local_py), hits) in per_page_fb {
                let Some(mc) = self.resident_by_object.get_mut(&oid) else {
                    continue;
                };
                let mat_queue = scene
                    .materials
                    .get(mc.material_id)
                    .map_or(2000u16, |m| m.queue);
                let card_shader_id = req
                    .custom_shader_by_queue
                    .get(&mat_queue)
                    .copied()
                    .unwrap_or(req.default_card_shader_id);
                if card_shader_id == 0 {
                    continue;
                }
                let Some(card) = mc.cards.get_mut(card_local_idx) else {
                    continue;
                };
                if !card.is_visible {
                    continue;
                }
                feedback_requests_received += 1;
                let clamped_res = desired_res.min(max_res_for_atlas);
                let (_, _, h_pages_x, h_pages_y, _, _) =
                    compute_mip_desc(clamped_res, card.res_level_bias_x, card.res_level_bias_y);
                let px = local_px.min(h_pages_x.saturating_sub(1));
                let py = local_py.min(h_pages_y.saturating_sub(1));
                if card.hires_res_level >= clamped_res {
                    if let Some(existing) = card
                        .hires_pages
                        .iter_mut()
                        .find(|p| p.local_page_x == px && p.local_page_y == py)
                    {
                        existing.last_used_frame = frame;
                        continue;
                    }
                }
                if clamped_res > card.allocated_res_level {
                    let req_dist =
                        feedback_priority_distance(card.card_viewer_dist, hits, raw_total);
                    let distance_bin = get_mesh_card_distance_bin(req_dist);
                    request_histogram[distance_bin] += 1;
                    all_requests.push(SurfaceCacheRequest {
                        oid,
                        card_local_idx,
                        res_level: clamped_res,
                        local_page_xy: Some((px, py)),
                        distance_bin,
                        req_distance_m: req_dist,
                        is_recapture: false,
                        is_hires_feedback: true,
                    });
                }
            }
        }

        // 2c. UE 5.9.0 16-bucket histogram cut + `ProcessLumenSurfaceCacheRequests`
        //     (`LumenSceneRendering.cpp:1170-1280, 1760-1806`):
        //     select up to `max_captures` highest-priority requests by distance bucket,
        //     retain the old mip until the replacement fits both atlases, apply
        //     `EvictOldestAllocation(MaxFramesSinceLastUsed = 2)` + progressive
        //     `NewLockedAllocationResLevel` downgrade down to `SC_MIN_RES_LEVEL` (8x8),
        //     and only map physical pages that also fit into the 512x512 capture atlas.
        let mut total_selected = 0u32;
        let mut last_bucket_index = SC_NUM_DISTANCE_BUCKETS;
        let mut last_bucket_quota = 0u32;
        for (b, &cnt) in request_histogram.iter().enumerate() {
            total_selected += cnt;
            if total_selected >= max_captures {
                last_bucket_index = b;
                last_bucket_quota = max_captures.saturating_sub(total_selected - cnt);
                break;
            }
        }

        let mut selected_requests: Vec<SurfaceCacheRequest> = Vec::new();
        if !all_requests.is_empty() && max_captures > 0 {
            // Deterministic ordering within buckets: nearest distance first, stable tie-break by (oid, card).
            all_requests.sort_unstable_by(|a, b| {
                a.distance_bin
                    .cmp(&b.distance_bin)
                    .then_with(|| a.req_distance_m.total_cmp(&b.req_distance_m))
                    .then_with(|| a.oid.cmp(&b.oid))
                    .then_with(|| a.card_local_idx.cmp(&b.card_local_idx))
            });
            let mut rem_last_bucket = last_bucket_quota;
            for r in all_requests {
                if r.distance_bin > last_bucket_index {
                    break;
                }
                if r.distance_bin == last_bucket_index {
                    if rem_last_bucket == 0 {
                        continue;
                    }
                    rem_last_bucket -= 1;
                }
                selected_requests.push(r);
                if selected_requests.len() as u32 >= max_captures {
                    break;
                }
            }
        }

        let mut scheduled_capture_pages = 0u32;
        for sreq in selected_requests {
            if scheduled_capture_pages >= max_captures {
                break;
            }
            if sreq.is_recapture {
                self.schedule_card_recapture(
                    sreq.oid,
                    sreq.card_local_idx,
                    max_captures,
                    &mut scheduled_capture_pages,
                );
            } else if sreq.is_hires_feedback {
                let (lpx, lpy) = sreq.local_page_xy.unwrap_or((0, 0));
                if self.alloc_sparse_hires_page(
                    sreq.oid,
                    sreq.card_local_idx,
                    sreq.res_level,
                    lpx,
                    lpy,
                    frame,
                    &mut evicted_pages,
                ) {
                    scheduled_capture_pages += 1;
                    feedback_hires_upgrades += 1;
                }
            } else {
                self.alloc_locked_card_mip(
                    sreq,
                    frame,
                    &mut evicted_pages,
                    &mut downgraded_cards,
                    &mut scheduled_capture_pages,
                );
            }
        }

        // 3. Pack deterministic GPU arrays (`s_mesh_cards`, `s_cards`, `s_card_pages`, `s_page_table`)
        //    and emit `PendingCardCapture` entries with exact final `gpu_page_index`.
        self.scratch_mesh_cards_bytes.clear();
        self.scratch_cards_bytes.clear();
        self.scratch_card_pages_bytes.clear();
        self.scratch_page_table_bytes.clear();
        self.feedback_card_index_map.clear();

        let inv_atlas = 1.0 / (self.atlas_size as f32);

        // Cache the distance once per owner instead of probing the map twice per comparison.
        let mut ordered_oids: Vec<_> = self
            .resident_by_object
            .iter()
            .map(|(&oid, mc)| (oid, mc.viewer_dist))
            .collect();
        ordered_oids.sort_unstable_by(|(a, da), (b, db)| da.total_cmp(db).then_with(|| a.cmp(b)));

        let mut total_mesh_cards = 0u32;
        let mut total_cards = 0u32;
        let mut total_pages = 0u32;
        let mut page_table_cursor = 0u32;

        for (oid, _) in ordered_oids {
            let Some(mc) = self.resident_by_object.get_mut(&oid) else {
                continue;
            };
            let mc_idx = total_mesh_cards;
            mc.gpu_mesh_cards_index = mc_idx;
            // Resolve the current layout even when this owner reused all its pages.
            let batch_offset = oid.member.map(|index| {
                scene.instance_batches[&oid.object_id].batch_row_offset + index
            });
            let mapping_row = batch_offset.map_or(mc.scene_row as usize, |offset| {
                obj_count + offset as usize
            });
            self.row_to_mesh_cards[mapping_row] = mc_idx;
            let card_offset = total_cards;
            let num_cards = mc.cards.len() as u32;
            let mat_queue = scene
                .materials
                .get(mc.material_id)
                .map_or(2000u16, |m| m.queue);
            let card_shader_id = req
                .custom_shader_by_queue
                .get(&mat_queue)
                .copied()
                .unwrap_or(req.default_card_shader_id);
            let cull_bits = if mc.mostly_two_sided {
                RENDER_STATE_CULL_NONE
            } else {
                RENDER_STATE_CULL_BACK
            };
            let front_bits = if mc.neg_det {
                RENDER_STATE_FRONT_FACE_CW
            } else {
                0
            };
            let capture_rs_bits =
                RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_GREATER | cull_bits | front_bits;
            let (vertex_layout_id, submeshes_slice) = match scene.meshes.get(mc.mesh_id) {
                Ok(mesh_meta) => {
                    let row_idx = mc.scene_row as usize;
                    let sm_start = scene.submesh_start.get(row_idx).copied().unwrap_or(0) as usize;
                    let sm_count = scene.submesh_count.get(row_idx).copied().unwrap_or(0) as usize;
                    let list = if sm_count > 0 && sm_start + sm_count <= mesh_meta.submeshes.len() {
                        mesh_meta.submeshes[sm_start..sm_start + sm_count].to_vec()
                    } else if !mesh_meta.submeshes.is_empty() {
                        mesh_meta.submeshes.clone()
                    } else {
                        Vec::new()
                    };
                    (mesh_meta.vertex_layout_id, list)
                }
                Err(_) => (0u16, Vec::new()),
            };

            for (card_local_idx, card) in mc.cards.iter_mut().enumerate() {
                let card_idx = total_cards;
                total_cards += 1;
                self.feedback_card_index_map.push((oid, card_local_idx));
                let has_pages = !card.pages.is_empty();
                let pt_off = page_table_cursor;
                card.page_table_offset = pt_off;
                let pt_count = card.size_in_pages_x * card.size_in_pages_y;
                page_table_cursor += pt_count;

                let mut pt_entries: Vec<[u32; 2]> = vec![[0, 0]; pt_count as usize];
                for page in &mut card.pages {
                    let page_idx = total_pages;
                    total_pages += 1;
                    if let Some(pt_entry) = pack_gpu_card_page(
                        page,
                        page_idx,
                        card_idx,
                        pt_off,
                        card.card_viewer_dist,
                        card.world_origin,
                        card.world_axis_x,
                        card.world_axis_y,
                        card.world_axis_z,
                        card.local_extent,
                        mc.scene_row,
                        batch_offset,
                        mc.mesh_id,
                        mc.skin_slot,
                        mc.material_id,
                        mat_queue,
                        card_shader_id,
                        capture_rs_bits,
                        vertex_layout_id,
                        &submeshes_slice,
                        req.cached_pre_exposure,
                        scene.elapsed_seconds as f32,
                        lights_changed,
                        inv_atlas,
                        &mut self.pending_captures,
                        &mut self.scratch_card_pages_bytes,
                    ) {
                        let slot =
                            (page.local_page_x + page.local_page_y * card.size_in_pages_x) as usize;
                        if slot < pt_entries.len() {
                            pt_entries[slot] = pt_entry;
                        }
                    }
                }

                for e in &pt_entries {
                    push_u32(&mut self.scratch_page_table_bytes, e[0]);
                    push_u32(&mut self.scratch_page_table_bytes, e[1]);
                }

                // Emit sparse Hi-Res flattened page table when any hi-res pages are resident,
                // pre-filled with parent locked entries so unallocated hi-res quadrants fall back
                // cleanly to the locked low-res mip with zero black holes.
                let (hires_px, hires_py, hires_pt_off) = if !card.hires_pages.is_empty()
                    && card.hires_size_in_pages_x > 0
                    && card.hires_size_in_pages_y > 0
                {
                    let hpx = card.hires_size_in_pages_x;
                    let hpy = card.hires_size_in_pages_y;
                    let h_off = page_table_cursor;
                    let h_count = hpx * hpy;
                    page_table_cursor += h_count;
                    let mut h_entries: Vec<[u32; 2]> = vec![[0, 0]; h_count as usize];
                    if card.size_in_pages_x > 0 && card.size_in_pages_y > 0 {
                        for hy in 0..hpy {
                            let lpy = (hy * card.size_in_pages_y) / hpy;
                            for hx in 0..hpx {
                                let lpx = (hx * card.size_in_pages_x) / hpx;
                                let lslot = (lpx + lpy * card.size_in_pages_x) as usize;
                                if lslot < pt_entries.len() {
                                    h_entries[(hx + hy * hpx) as usize] = pt_entries[lslot];
                                }
                            }
                        }
                    }
                    for hpage in &mut card.hires_pages {
                        let page_idx = total_pages;
                        total_pages += 1;
                        if let Some(pt_entry) = pack_gpu_card_page(
                            hpage,
                            page_idx,
                            card_idx,
                            h_off,
                            card.card_viewer_dist,
                            card.world_origin,
                            card.world_axis_x,
                            card.world_axis_y,
                            card.world_axis_z,
                            card.local_extent,
                            mc.scene_row,
                            batch_offset,
                            mc.mesh_id,
                            mc.skin_slot,
                            mc.material_id,
                            mat_queue,
                            card_shader_id,
                            capture_rs_bits,
                            vertex_layout_id,
                            &submeshes_slice,
                            req.cached_pre_exposure,
                            scene.elapsed_seconds as f32,
                            lights_changed,
                            inv_atlas,
                            &mut self.pending_captures,
                            &mut self.scratch_card_pages_bytes,
                        ) {
                            let slot = (hpage.local_page_x + hpage.local_page_y * hpx) as usize;
                            if slot < h_entries.len() {
                                h_entries[slot] = pt_entry;
                            }
                        }
                    }
                    for e in &h_entries {
                        push_u32(&mut self.scratch_page_table_bytes, e[0]);
                        push_u32(&mut self.scratch_page_table_bytes, e[1]);
                    }
                    card.hires_page_table_offset = h_off;
                    (hpx, hpy, h_off)
                } else {
                    card.hires_page_table_offset = u32::MAX;
                    (0, 0, u32::MAX)
                };

                // Pack GpuCardData (96B): WorldToLocalRot rows = [AxisX, AxisY, AxisZ] transposed!
                let rot0 = [
                    card.world_axis_x[0],
                    card.world_axis_y[0],
                    card.world_axis_z[0],
                ];
                let rot1 = [
                    card.world_axis_x[1],
                    card.world_axis_y[1],
                    card.world_axis_z[1],
                ];
                let rot2 = [
                    card.world_axis_x[2],
                    card.world_axis_y[2],
                    card.world_axis_z[2],
                ];
                push_vec4(
                    &mut self.scratch_cards_bytes,
                    [rot0[0], rot0[1], rot0[2], card.world_origin[0]],
                );
                push_vec4(
                    &mut self.scratch_cards_bytes,
                    [rot1[0], rot1[1], rot1[2], card.world_origin[1]],
                );
                push_vec4(
                    &mut self.scratch_cards_bytes,
                    [rot2[0], rot2[1], rot2[2], card.world_origin[2]],
                );
                let packed_axes_dir = (card.packed_axes & 0x1FF)
                    | ((hires_px & 0x3F) << 9)
                    | ((card.dir_index & 0xF) << 16)
                    | if has_pages { 1u32 << 24 } else { 0 }
                    | if mc.is_far_field { SC_CARD_FLAG_FAR_FIELD } else { 0 }
                    | ((hires_py & 0x3F) << 26);
                push_vec4(
                    &mut self.scratch_cards_bytes,
                    [
                        card.mc_origin[0],
                        card.mc_origin[1],
                        card.mc_origin[2],
                        f32::from_bits(packed_axes_dir),
                    ],
                );
                let res_tex_x =
                    (card.size_in_pages_x * SC_VIRTUAL_PAGE_SIZE).max(SC_MIN_CARD_RESOLUTION);
                let res_tex_y =
                    (card.size_in_pages_y * SC_VIRTUAL_PAGE_SIZE).max(SC_MIN_CARD_RESOLUTION);
                let avg_texel = 0.5
                    * (2.0 * card.local_extent[0] / res_tex_x as f32
                        + 2.0 * card.local_extent[1] / res_tex_y as f32);
                push_vec4(
                    &mut self.scratch_cards_bytes,
                    [
                        card.mc_extent[0],
                        card.mc_extent[1],
                        card.mc_extent[2],
                        avg_texel,
                    ],
                );
                let size_pages_xy =
                    (card.size_in_pages_x & 0xFFFF) | ((card.size_in_pages_y & 0xFFFF) << 16);
                let bias_flags = (card.res_level_bias_x & 0xFF)
                    | ((card.res_level_bias_y & 0xFF) << 8)
                    | ((mc.lighting_channels & 0xFFFF) << 16);
                push_u32(&mut self.scratch_cards_bytes, size_pages_xy);
                push_u32(&mut self.scratch_cards_bytes, pt_off);
                push_u32(&mut self.scratch_cards_bytes, bias_flags);
                push_u32(&mut self.scratch_cards_bytes, hires_pt_off);
            }

            // Pack GpuMeshCards (80B): WorldToLocalRot rows = transpose([rx, ry, rz])!
            let b = &mc.basis;
            push_vec4(
                &mut self.scratch_mesh_cards_bytes,
                [b[0][0], b[1][0], b[2][0], mc.world_origin[0]],
            );
            push_vec4(
                &mut self.scratch_mesh_cards_bytes,
                [b[0][1], b[1][1], b[2][1], mc.world_origin[1]],
            );
            push_vec4(
                &mut self.scratch_mesh_cards_bytes,
                [b[0][2], b[1][2], b[2][2], mc.world_origin[2]],
            );
            let flags_num = (num_cards & 0xFFFF) | if mc.mostly_two_sided { 0x2_0000 } else { 0 };
            push_u32(&mut self.scratch_mesh_cards_bytes, card_offset);
            push_u32(&mut self.scratch_mesh_cards_bytes, flags_num);
            push_u32(&mut self.scratch_mesh_cards_bytes, mc.card_lookup[0]);
            push_u32(&mut self.scratch_mesh_cards_bytes, mc.card_lookup[1]);
            push_u32(&mut self.scratch_mesh_cards_bytes, mc.card_lookup[2]);
            push_u32(&mut self.scratch_mesh_cards_bytes, mc.card_lookup[3]);
            push_u32(&mut self.scratch_mesh_cards_bytes, mc.card_lookup[4]);
            push_u32(&mut self.scratch_mesh_cards_bytes, mc.card_lookup[5]);
            total_mesh_cards += 1;
        }

        // Partition pending captures so newly allocated slots (!is_recapture) precede in-place
        // material recaptures (is_recapture); Pass 2b clears direct/indirect only for the prefix.
        self.pending_captures.sort_by_key(|c| c.is_recapture);

        // Ensure non-empty valid storage buffers (wgpu requires size >= stride).
        if self.scratch_mesh_cards_bytes.is_empty() {
            self.scratch_mesh_cards_bytes
                .resize(GPU_MESH_CARDS_STRIDE_BYTES, 0);
        }
        if self.scratch_cards_bytes.is_empty() {
            self.scratch_cards_bytes
                .resize(GPU_CARD_DATA_STRIDE_BYTES, 0);
        }
        if self.scratch_card_pages_bytes.is_empty() {
            self.scratch_card_pages_bytes
                .resize(GPU_CARD_PAGE_DATA_STRIDE_BYTES, 0);
        }
        if self.scratch_page_table_bytes.is_empty() {
            self.scratch_page_table_bytes
                .resize(GPU_PAGE_TABLE_ENTRY_BYTES, 0);
        }

        {
            let mut deferred_buffers = frame_batch.deferred_buffers_mut();
            reallocated |= upload_growing_storage_buf(
                device,
                queue,
                &mut self.mesh_cards_buf,
                "kernel.sc.mesh_cards",
                &self.scratch_mesh_cards_bytes,
                &mut deferred_buffers,
            );
            reallocated |= upload_growing_storage_buf(
                device,
                queue,
                &mut self.cards_buf,
                "kernel.sc.cards",
                &self.scratch_cards_bytes,
                &mut deferred_buffers,
            );
            reallocated |= upload_growing_storage_buf(
                device,
                queue,
                &mut self.card_pages_buf,
                "kernel.sc.card_pages",
                &self.scratch_card_pages_bytes,
                &mut deferred_buffers,
            );
            reallocated |= upload_growing_storage_buf(
                device,
                queue,
                &mut self.page_table_buf,
                "kernel.sc.page_table",
                &self.scratch_page_table_bytes,
                &mut deferred_buffers,
            );
        }

        let pre_exp = req.cached_pre_exposure.max(1e-4);
        let mut params_bytes = [0u8; GPU_SC_PARAMS_BYTES];
        params_bytes[0..4].copy_from_slice(&total_mesh_cards.to_le_bytes());
        params_bytes[4..8].copy_from_slice(&total_cards.to_le_bytes());
        params_bytes[8..12].copy_from_slice(&total_pages.to_le_bytes());
        params_bytes[12..16].copy_from_slice(&self.atlas_size.to_le_bytes());
        params_bytes[16..20].copy_from_slice(&(self.atlas_size as f32).to_le_bytes());
        params_bytes[20..24].copy_from_slice(&inv_atlas.to_le_bytes());
        params_bytes[24..28].copy_from_slice(&pre_exp.to_le_bytes());
        params_bytes[28..32].copy_from_slice(&(1.0 / pre_exp).to_le_bytes());
        if self.params_buf.is_none() {
            self.params_buf = Some(create_traceable_buffer(
                device,
                &wgpu::BufferDescriptor {
                    label: Some("kernel.sc.params"),
                    size: GPU_SC_PARAMS_BYTES as u64,
                    usage: wgpu::BufferUsages::UNIFORM
                        | wgpu::BufferUsages::STORAGE
                        | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                },
            ));
            reallocated = true;
        }
        if let Some(ref buf) = self.params_buf {
            queue.write_buffer(buf, 0, &params_bytes);
        }

        // Ensure persistent per-page temporal state buffer (`array<vec4<u32>>`, 16B/slot)
        // covers `next_page_state_slot`, preserving existing GPU slots on growth and zeroing
        // newly allocated or recycled slots strictly in command order (mirroring UE 5.9 RDG
        // ResizeBufferIfNeeded -> MemcpyResource -> per-page update ordering).
        let required_state_slots = self.next_page_state_slot.max(64).next_power_of_two();
        let mut grew_page_state = false;
        if self.page_state_buf.is_none() || self.page_state_capacity < required_state_slots {
            let prev_capacity = self.page_state_capacity;
            let new_bytes = (required_state_slots as u64) * 16;
            let new_buf = create_traceable_buffer(
                device,
                &wgpu::BufferDescriptor {
                    label: Some("kernel.sc.page_state"),
                    size: new_bytes,
                    usage: wgpu::BufferUsages::STORAGE
                        | wgpu::BufferUsages::COPY_DST
                        | wgpu::BufferUsages::COPY_SRC,
                    mapped_at_creation: false,
                },
            );
            let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.sc.page_state.grow"),
            });
            enc.clear_buffer(&new_buf, 0, None);
            let old_buf = self.page_state_buf.replace(new_buf);
            let active_buf = self.page_state_buf.as_ref().unwrap();
            if let Some(ref old) = old_buf {
                let copy_len = (prev_capacity as u64 * 16).min(new_bytes);
                if copy_len > 0 {
                    enc.copy_buffer_to_buffer(old, 0, active_buf, 0, copy_len);
                }
                // Clear recycled slots strictly after `copy_buffer_to_buffer` on the same encoder
                // so stale copied slots from `old` cannot overwrite freshly reallocated slots.
                // Brand-new slots `>= prev_capacity` are already zeroed by `clear_buffer(&new_buf, 0, None)`.
                for &slot in &self.dirty_page_state_slots {
                    if slot < prev_capacity && slot < required_state_slots {
                        enc.clear_buffer(active_buf, u64::from(slot) * 16, Some(16));
                    }
                }
            }
            self.dirty_page_state_slots.clear();
            frame_batch.submit_or_enqueue(queue, enc.finish(), old_buf);
            self.page_state_capacity = required_state_slots;
            reallocated = true;
            grew_page_state = true;
        }
        if !grew_page_state && !self.dirty_page_state_slots.is_empty() {
            if let Some(ref buf) = self.page_state_buf {
                if frame_batch.is_active() {
                    // Inside a frame batch, record dirty-slot clears into the batch command stream
                    // so they execute strictly AFTER earlier sub-frames in the same batch rather
                    // than before them via `queue.write_buffer`.
                    let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("kernel.sc.page_state.clear_dirty"),
                    });
                    for &slot in &self.dirty_page_state_slots {
                        if slot < self.page_state_capacity {
                            enc.clear_buffer(buf, u64::from(slot) * 16, Some(16));
                        }
                    }
                    frame_batch.submit_or_enqueue(queue, enc.finish(), std::iter::empty());
                } else {
                    const ZERO_STATE: [u8; 16] = [0u8; 16];
                    for &slot in &self.dirty_page_state_slots {
                        if slot < self.page_state_capacity {
                            queue.write_buffer(buf, u64::from(slot) * 16, &ZERO_STATE);
                        }
                    }
                }
            }
            self.dirty_page_state_slots.clear();
        }

        if self.row_to_mesh_cards != self.prev_row_to_mesh_cards {
            self.prev_row_to_mesh_cards.clear();
            self.prev_row_to_mesh_cards
                .extend_from_slice(&self.row_to_mesh_cards);
            self.mapping_generation = self.mapping_generation.wrapping_add(1);
        }

        self.last_stats = SurfaceCacheStats {
            atlas_size: self.atlas_size,
            mesh_cards_count: total_mesh_cards,
            cards_count: total_cards,
            pages_count: total_pages,
            captured_this_frame: self.pending_captures.len() as u32,
            culled_cards,
            downgraded_cards,
            evicted_pages,
            feedback_requests_received,
            feedback_hires_upgrades,
            feedback_hires_downgrades,
            exposure_epoch_recaches: self.exposure_epoch_recaches,
            occupied_texels: self.allocator.occupied_texels(),
            total_texels: self.allocator.total_texels(),
            estimated_atlas_vram_bytes: self
                .atlases
                .as_ref()
                .map_or(0, SurfaceCacheAtlases::estimated_vram_bytes),
        };
        reallocated
    }
}

#[allow(clippy::too_many_arguments)]
fn pack_gpu_card_page(
    page: &mut ResidentPage,
    page_idx: u32,
    card_idx: u32,
    pt_off: u32,
    card_viewer_dist: f32,
    world_origin: [f32; 3],
    world_axis_x: [f32; 3],
    world_axis_y: [f32; 3],
    world_axis_z: [f32; 3],
    local_extent: [f32; 3],
    scene_row: u32,
    batch_offset: Option<u32>,
    mesh_id: u32,
    skin_slot: u32,
    material_id: u32,
    material_queue: u16,
    card_shader_id: u32,
    render_state_bits: u32,
    vertex_layout_id: u16,
    submeshes: &[SubmeshRange],
    cached_pre_exposure: f32,
    elapsed_seconds: f32,
    lights_changed: bool,
    inv_atlas: f32,
    pending_captures: &mut Vec<PendingCardCapture>,
    scratch_card_pages_bytes: &mut Vec<u8>,
) -> Option<[u32; 2]> {
    page.gpu_page_index = page_idx;
    let mut just_captured = false;
    let mut is_resampled = false;
    if let Some(cap_rect) = page.pending_capture_rect.take() {
        let is_recapture = page.pending_is_recapture;
        page.pending_is_recapture = false;
        let resample_sources = std::mem::take(&mut page.pending_resample_sources);
        if card_shader_id != 0 {
            just_captured = true;
            is_resampled = !is_recapture && !resample_sources.is_empty();
            page.has_valid_capture = true;
            pending_captures.push(PendingCardCapture {
                scene_row,
                batch_offset,
                mesh_id,
                skin_slot,
                material_id,
                material_queue,
                card_shader_id,
                render_state_bits,
                vertex_layout_id,
                submeshes: submeshes.to_vec(),
                capture_rect: cap_rect,
                physical_rect: page.rect,
                card_uv_rect: page.card_uv_rect,
                world_origin,
                world_axis_x,
                world_axis_y,
                world_axis_z,
                local_extent,
                cached_pre_exposure,
                elapsed_seconds,
                is_recapture,
                gpu_page_index: page_idx,
                resample_sources,
            });
        }
    }

    let pt_entry = if page.has_valid_capture {
        let bx = (page.rect.x / SC_MIN_CARD_RESOLUTION) & 0xFFF;
        let by = (page.rect.y / SC_MIN_CARD_RESOLUTION) & 0xFFF;
        let pt_word0 = bx
            | (by << 12)
            | ((page.res_level_x & 0xF) << 24)
            | ((page.res_level_y & 0xF) << 28);
        Some([pt_word0, page_idx])
    } else {
        None
    };

    let size_xy = (page.rect.w & 0xFFFF) | ((page.rect.h & 0xFFFF) << 16);
    let tiles_x = (page.rect.w / 8).max(1);
    let tiles_y = (page.rect.h / 8).max(1);
    let tiles_xy = (tiles_x & 0xFFFF) | ((tiles_y & 0xFFFF) << 16);
    let atlas_uv = [
        page.rect.x as f32 * inv_atlas,
        page.rect.y as f32 * inv_atlas,
        (page.rect.x + page.rect.w) as f32 * inv_atlas,
        (page.rect.y + page.rect.h) as f32 * inv_atlas,
    ];
    push_u32(scratch_card_pages_bytes, card_idx);
    push_u32(scratch_card_pages_bytes, pt_off);
    push_u32(scratch_card_pages_bytes, size_xy);
    push_u32(scratch_card_pages_bytes, tiles_xy);
    for f in page.card_uv_rect {
        push_f32(scratch_card_pages_bytes, f);
    }
    for f in atlas_uv {
        push_f32(scratch_card_pages_bytes, f);
    }
    let phys_xy = (page.rect.x & 0xFFFF) | ((page.rect.y & 0xFFFF) << 16);
    let mut page_flags = 0u32;
    if just_captured {
        page_flags |= SC_PAGE_FLAG_JUST_CAPTURED;
        if is_resampled {
            page_flags |= SC_PAGE_FLAG_RESAMPLED;
        }
    } else if !page.has_valid_capture {
        page_flags |= SC_PAGE_FLAG_UNCAPTURED;
    }
    if lights_changed {
        page_flags |= SC_PAGE_FLAG_LIGHT_DIRTY;
    }
    let dist_cm = (card_viewer_dist.clamp(0.0, 65000.0) * 100.0) as u32;
    push_u32(scratch_card_pages_bytes, page.state_slot);
    push_u32(scratch_card_pages_bytes, phys_xy);
    push_u32(scratch_card_pages_bytes, page_flags);
    push_u32(scratch_card_pages_bytes, dist_cm);
    pt_entry
}

fn upload_growing_storage_buf(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    slot: &mut Option<wgpu::Buffer>,
    label: &str,
    bytes: &[u8],
    deferred_buffers: &mut Option<&mut Vec<wgpu::Buffer>>,
) -> bool {
    let needed = (bytes.len() as u64).max(16);
    let mut reallocated = false;
    let need_new = slot.as_ref().is_none_or(|b| b.size() < needed);
    if need_new {
        let cap = needed.next_power_of_two().max(256);
        let new_buf = create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some(label),
                size: cap,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );
        if let Some(old) = slot.replace(new_buf) {
            if let Some(list) = deferred_buffers.as_deref_mut() {
                list.push(old);
            } else {
                old.destroy();
            }
        }
        reallocated = true;
    }
    if let Some(ref buf) = *slot {
        queue.write_buffer(buf, 0, bytes);
    }
    reallocated
}

#[inline]
fn push_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn push_f32(out: &mut Vec<u8>, v: f32) {
    out.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn push_vec4(out: &mut Vec<u8>, v: [f32; 4]) {
    for x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
}

#[inline]
fn transform_dir(basis: &[[f32; 3]; 3], local_d: [f32; 3]) -> [f32; 3] {
    [
        basis[0][0] * local_d[0] + basis[1][0] * local_d[1] + basis[2][0] * local_d[2],
        basis[0][1] * local_d[0] + basis[1][1] * local_d[1] + basis[2][1] * local_d[2],
        basis[0][2] * local_d[0] + basis[1][2] * local_d[1] + basis[2][2] * local_d[2],
    ]
}

#[inline]
fn distance_point_to_box(p: [f32; 3], bmin: [f32; 3], bmax: [f32; 3]) -> f32 {
    let dx = if p[0] < bmin[0] {
        bmin[0] - p[0]
    } else if p[0] > bmax[0] {
        p[0] - bmax[0]
    } else {
        0.0
    };
    let dy = if p[1] < bmin[1] {
        bmin[1] - p[1]
    } else if p[1] > bmax[1] {
        p[1] - bmax[1]
    } else {
        0.0
    };
    let dz = if p[2] < bmin[2] {
        bmin[2] - p[2]
    } else if p[2] > bmax[2] {
        p[2] - bmax[2]
    } else {
        0.0
    };
    (dx * dx + dy * dy + dz * dz).sqrt()
}

#[inline]
fn approx_eq_mat4(a: &[f32; 16], b: &[f32; 16]) -> bool {
    for i in 0..16 {
        if (a[i] - b[i]).abs() > 1e-4 {
            return false;
        }
    }
    true
}

/// Exact UE `FLumenCard::ComputeAndSetResLevelXYBias` (`LumenMeshCards.cpp:1358-1378`).
pub fn compute_res_level_xy_bias(extent_x: f32, extent_y: f32) -> (u32, u32) {
    let ex = extent_x.max(1e-4);
    let ey = extent_y.max(1e-4);
    let aspect = ex / ey;
    if aspect >= 1.0 {
        let r = aspect.round().max(1.0) as u32;
        (0, (31 - r.leading_zeros()).min(8))
    } else {
        let r = (1.0 / aspect).round().max(1.0) as u32;
        ((31 - r.leading_zeros()).min(8), 0)
    }
}

#[path = "surface_cache_residency.rs"]
mod surface_cache_residency;
pub use surface_cache_residency::{
    compute_card_uv_rect, compute_mip_desc, compute_target_res_level,
    evaluate_card_visibility_and_res_level, evaluate_card_visibility_and_res_level_scaled,
    evaluate_far_field_card_visibility_and_res_level,
    evaluate_far_field_card_visibility_and_res_level_scaled, get_mesh_card_distance_bin,
    min_distance_views_to_box, surface_cache_resolution_scale,
};

/// Detects whether a standard PBR material carries non-zero emissive (`param_bytes[32..44]`,
/// matching `scene_accel.rs:878`) for UE 5.9.0 `bEmissiveLightSource` culling exception.
#[inline]
fn material_is_emissive_light_source(param_bytes: &[u8]) -> bool {
    if param_bytes.len() < 44 {
        return false;
    }
    let read_f32 = |off: usize| -> f32 {
        let b: [u8; 4] = [
            param_bytes[off],
            param_bytes[off + 1],
            param_bytes[off + 2],
            param_bytes[off + 3],
        ];
        let v = f32::from_le_bytes(b);
        if v.is_finite() {
            v
        } else {
            0.0
        }
    };
    read_f32(32) > 1e-4 || read_f32(36) > 1e-4 || read_f32(40) > 1e-4
}

/// Detects UE 5.9.0 Two-Sided Foliage shading model (`shading_model == 6` in `param_bytes[92..96]`,
/// matching `scene_accel.rs:940` and `bump-n.wgsl:106`).
#[inline]
fn material_is_two_sided_foliage(param_bytes: &[u8]) -> bool {
    if param_bytes.len() < 96 {
        return false;
    }
    let raw = f32::from_le_bytes([
        param_bytes[92],
        param_bytes[93],
        param_bytes[94],
        param_bytes[95],
    ]);
    if !raw.is_finite() {
        return false;
    }
    ((raw.max(0.0) + 0.5) as u32 & 0xFF) == 6
}

/// Scans a physical command stream for `PHYS_PREPARE_SURFACE_CACHE` (`0x9d`).
pub fn parse_prepare_surface_cache_request(
    phys_cmds: &[u32],
) -> Option<SurfaceCachePrepareRequest> {
    use forgeax_render_kernel_core::planner::PHYS_PREPARE_SURFACE_CACHE;
    let mut cursor = 0usize;
    while cursor < phys_cmds.len() {
        let hdr = phys_cmds[cursor];
        let opcode = (hdr & 0xFFFF) as u16;
        let word_len = (hdr >> 16) as usize;
        if word_len == 0 || cursor + word_len > phys_cmds.len() {
            return None;
        }
        if opcode == PHYS_PREPARE_SURFACE_CACHE && word_len >= 8 {
            let atlas_size = phys_cmds[cursor + 1];
            let default_card_shader_id = phys_cmds[cursor + 2];
            let cam_x = f32::from_bits(phys_cmds[cursor + 3]);
            let cam_y = f32::from_bits(phys_cmds[cursor + 4]);
            let cam_z = f32::from_bits(phys_cmds[cursor + 5]);
            let pre_exp = f32::from_bits(phys_cmds[cursor + 6]);
            let flags = phys_cmds[cursor + 7];
            let custom_count = (flags & 0xFFFF) as usize;
            let max_captures = (flags >> 16) & 0xFFFF;
            let mut custom_shader_by_queue = HashMap::with_capacity(custom_count);
            let mut custom_wpo_shader_by_material = HashMap::new();
            for i in 0..custom_count {
                let base = cursor + 8 + i * 2;
                if base + 1 < cursor + word_len {
                    let raw_key = phys_cmds[base];
                    let sid = phys_cmds[base + 1];
                    if (raw_key & 0xC000_0000) == 0xC000_0000 {
                        // Reserved zero-ABI-churn RT cull & scalability config tag (`executor_rt`).
                        continue;
                    }
                    if (raw_key & SC_CUSTOM_ENTRY_WPO_FLAG) != 0 {
                        custom_wpo_shader_by_material
                            .insert(raw_key & !SC_CUSTOM_ENTRY_WPO_FLAG, sid);
                    } else {
                        let q = (raw_key & 0xFFFF) as u16;
                        custom_shader_by_queue.insert(q, sid);
                    }
                }
            }
            return Some(SurfaceCachePrepareRequest {
                atlas_size,
                default_card_shader_id,
                camera_pos: [cam_x, cam_y, cam_z],
                cached_pre_exposure: if pre_exp.is_finite() && pre_exp > 0.0 {
                    pre_exp
                } else {
                    1.0
                },
                max_captures_per_frame: max_captures,
                custom_shader_by_queue,
                custom_wpo_shader_by_material,
            });
        }
        cursor += word_len;
    }
    None
}

#[cfg(test)]
#[path = "surface_cache_tests.rs"]
mod tests;
