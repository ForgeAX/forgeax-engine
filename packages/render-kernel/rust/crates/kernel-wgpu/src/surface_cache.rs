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
use crate::surface_cache_card_build::{CardTemplateEntry, SC_MAX_CARDS_PER_MESH};
use forgeax_render_kernel_core::pso::{
    RENDER_STATE_CULL_BACK, RENDER_STATE_CULL_NONE, RENDER_STATE_DEPTH_GREATER,
    RENDER_STATE_DEPTH_WRITE, RENDER_STATE_FRONT_FACE_CW,
};
use forgeax_render_kernel_core::scene::{
    RetainedRenderScene, SubmeshRange, OBJ_FLAG_TRANSPARENT, OBJ_FLAG_VISIBLE,
};
use std::collections::HashMap;

pub const SC_DEFAULT_ATLAS_SIZE: u32 = 4096;
pub const SC_MIN_ATLAS_SIZE: u32 = 128;
pub const SC_MAX_ATLAS_SIZE: u32 = 4096;
pub const SC_PHYSICAL_PAGE_SIZE: u32 = 128;
pub const SC_VIRTUAL_PAGE_SIZE: u32 = 127;
pub const SC_MIN_CARD_RESOLUTION: u32 = 8;
pub const SC_MIN_RES_LEVEL: u32 = 3; // 2^3 = 8
pub const SC_MAX_RES_LEVEL: u32 = 11; // 2^11 = 2048
pub const SC_SUB_ALLOC_RES_LEVEL: u32 = 7; // 2^7 = 128
pub const SC_CAPTURE_ATLAS_SIZE: u32 = 512;
pub const SC_DEFAULT_MAX_CAPTURES_PER_FRAME: u32 = 300;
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

pub const GPU_MESH_CARDS_STRIDE_BYTES: usize = 80; // 5 x vec4
pub const GPU_CARD_DATA_STRIDE_BYTES: usize = 96; // 6 x vec4
pub const GPU_CARD_PAGE_DATA_STRIDE_BYTES: usize = 64; // 4 x vec4
pub const GPU_PAGE_TABLE_ENTRY_BYTES: usize = 8; // vec2<u32>
pub const GPU_SC_PARAMS_BYTES: usize = 32; // 2 x vec4

/// Parsed parameters from `PHYS_PREPARE_SURFACE_CACHE`.
#[derive(Clone, Debug)]
pub struct SurfaceCachePrepareRequest {
    pub atlas_size: u32,
    pub default_card_shader_id: u32,
    pub camera_pos: [f32; 3],
    pub cached_pre_exposure: f32,
    pub max_captures_per_frame: u32,
    pub custom_shader_by_queue: HashMap<u16, u32>,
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

#[derive(Clone, Debug)]
struct ResidentPage {
    rect: PhysicalRect,
    card_uv_rect: [f32; 4],
    local_page_x: u32,
    local_page_y: u32,
    res_level_x: u32,
    res_level_y: u32,
    needs_capture: bool,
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
    world_origin: [f32; 3],
    world_axis_x: [f32; 3],
    world_axis_y: [f32; 3],
    world_axis_z: [f32; 3],
    res_level_bias_x: u32,
    res_level_bias_y: u32,
    size_in_pages_x: u32,
    size_in_pages_y: u32,
    page_table_offset: u32,
    pages: Vec<ResidentPage>,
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
    material_id: u32,
    material_sig: u64,
    world_matrix: [f32; 16],
    world_origin: [f32; 3],
    /// Columns `[rx, ry, rz]` of LocalToWorld rotation (so `WorldToLocalRot[row]` = column `row`).
    basis: [[f32; 3]; 3],
    mostly_two_sided: bool,
    neg_det: bool,
    cards: Vec<ResidentCard>,
    card_lookup: [u32; 6],
    last_seen_frame: u64,
    viewer_dist: f32,
    used_tight_bounds: bool,
    used_card_template: bool,
    gpu_mesh_cards_index: u32,
}

/// One card page scheduled for orthographic rasterization into the transient `512x512` Capture Atlas
/// and subsequent copy into the persistent Surface Cache atlases this frame.
#[derive(Clone, Debug)]
pub struct PendingCardCapture {
    pub scene_row: u32,
    /// Current offset in the synchronized group 2 batch region, if instanced.
    pub batch_offset: Option<u32>,
    pub mesh_id: u32,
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
    pub gpu_page_index: u32,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SurfaceCacheStats {
    pub atlas_size: u32,
    pub mesh_cards_count: u32,
    pub cards_count: u32,
    pub pages_count: u32,
    pub captured_this_frame: u32,
    pub occupied_texels: u64,
    pub total_texels: u64,
}

pub(crate) struct SurfaceCacheAtlases {
    pub(crate) atlas_size: u32,
    pub(crate) emissive_format: wgpu::TextureFormat,
    _depth_tex: wgpu::Texture,
    pub(crate) depth_view: wgpu::TextureView,
    _albedo_tex: wgpu::Texture,
    pub(crate) albedo_view: wgpu::TextureView,
    _normal_tex: wgpu::Texture,
    pub(crate) normal_view: wgpu::TextureView,
    _emissive_tex: wgpu::Texture,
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
    pub(crate) copy_pipeline: Option<wgpu::RenderPipeline>,
    pub(crate) copy_lighting_pipeline: Option<wgpu::RenderPipeline>,
    pub(crate) copy_bgl: Option<wgpu::BindGroupLayout>,
    pub(crate) copy_quads_buf: Option<wgpu::Buffer>,
    pub(crate) copy_quads_bg: Option<wgpu::BindGroup>,
    pub(crate) capture_view_buf: Option<wgpu::Buffer>,
    pub(crate) capture_view_bg: Option<wgpu::BindGroup>,
    pub(crate) capture_rows_buf: Option<wgpu::Buffer>,
    pub(crate) capture_rows_bg: Option<wgpu::BindGroup>,
}

impl SurfaceCacheAtlases {
    fn retire(self, frame_batch: &mut FrameBatchState) {
        for tex in [
            self._depth_tex,
            self._albedo_tex,
            self._normal_tex,
            self._emissive_tex,
            self._direct_tex,
            self._indirect_tex,
            self._final_tex,
            self._cap_albedo_tex,
            self._cap_normal_tex,
            self._cap_emissive_tex,
            self._cap_depth_tex,
        ] {
            frame_batch.defer_or_destroy_texture(tex);
        }
        frame_batch.defer_or_destroy_buffer(self.tile_shadow_ds_buf);
        for buf in [
            self.copy_quads_buf,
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
    pub(crate) atlases: Option<SurfaceCacheAtlases>,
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
            atlases: None,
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

    /// Ordinary scene rows followed by the current retained batch ranges.
    /// Batch parents, unused capacity and nonresident members have no group.
    pub fn row_to_mesh_cards(&self) -> &[u32] {
        &self.row_to_mesh_cards
    }

    pub fn mapping_generation(&self) -> u64 {
        self.mapping_generation
    }

    /// Marks all resident Surface Cache pages using `material_id` dirty for immediate re-capture
    /// (called when an in-place texture write or dynamic texture upload updates a bound texture).
    pub fn mark_material_dirty(&mut self, material_id: u32) {
        for rmc in self.resident_by_object.values_mut() {
            if rmc.material_id == material_id {
                for card in &mut rmc.cards {
                    for page in &mut card.pages {
                        page.needs_capture = true;
                        self.dirty_page_state_slots.push(page.state_slot);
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
        self.atlases = None;
    }

    fn ensure_atlases(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        requested_atlas_size: u32,
        rg11b10_renderable: bool,
        frame_batch: &mut FrameBatchState,
    ) -> bool {
        let clamped = requested_atlas_size
            .clamp(SC_MIN_ATLAS_SIZE, SC_MAX_ATLAS_SIZE)
            .div_ceil(SC_PHYSICAL_PAGE_SIZE)
            * SC_PHYSICAL_PAGE_SIZE;
        if let Some(ref a) = self.atlases {
            if a.atlas_size == clamped {
                return false;
            }
        }
        // Reallocate atlas cleanly on first use or size change.
        self.resident_by_object.clear();
        self.next_page_state_slot = 0;
        self.free_page_state_slots.clear();
        self.dirty_page_state_slots.clear();
        if let Some(old_page_state) = self.page_state_buf.take() {
            frame_batch.defer_or_destroy_buffer(old_page_state);
        }
        if let Some(old_atlases) = self.atlases.take() {
            old_atlases.retire(frame_batch);
        }
        self.page_state_capacity = 0;
        self.atlas_size = clamped;
        self.allocator = SurfaceCacheAllocator::new(clamped, clamped);

        let emissive_format = if rg11b10_renderable {
            wgpu::TextureFormat::Rg11b10Ufloat
        } else {
            wgpu::TextureFormat::Rgba16Float
        };
        let persistent_usage = wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC;
        let lighting_usage = persistent_usage | wgpu::TextureUsages::STORAGE_BINDING;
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
            persistent_usage,
        );
        let (albedo_tex, albedo_view) = make_atlas(
            "kernel.sc.albedo_atlas",
            wgpu::TextureFormat::Rgba8Unorm,
            persistent_usage,
        );
        let (normal_tex, normal_view) = make_atlas(
            "kernel.sc.normal_atlas",
            wgpu::TextureFormat::Rg8Unorm,
            persistent_usage,
        );
        let (emissive_tex, emissive_view) = make_atlas(
            "kernel.sc.emissive_atlas",
            emissive_format,
            persistent_usage,
        );
        let (direct_tex, direct_view) = make_atlas(
            "kernel.sc.direct_atlas",
            wgpu::TextureFormat::Rgba16Float,
            lighting_usage,
        );
        let (indirect_tex, indirect_view) = make_atlas(
            "kernel.sc.indirect_atlas",
            wgpu::TextureFormat::Rgba16Float,
            lighting_usage,
        );
        let (final_tex, final_view) = make_atlas(
            "kernel.sc.final_atlas",
            wgpu::TextureFormat::Rgba16Float,
            lighting_usage,
        );
        let tiles_per_axis = (clamped / 8).max(1) as u64;
        let tile_ds_bytes = (tiles_per_axis * tiles_per_axis * 8).max(16);
        let tile_shadow_ds_buf = create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.sc.tile_shadow_ds"),
                size: tile_ds_bytes,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );

        // Initialize persistent depth atlas to 1.0 (UE invalid texel sentinel) and color atlases to 0.
        let mut init_enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("kernel.sc.init_clear"),
        });
        {
            let _rp = init_enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.sc.init_clear.pass"),
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment {
                        view: &depth_view,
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
                        view: &albedo_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &normal_view,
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
                        view: &emissive_view,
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
            let _rp_lit = init_enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.sc.init_clear_lighting.pass"),
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment {
                        view: &direct_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &indirect_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &final_view,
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
        init_enc.clear_buffer(&tile_shadow_ds_buf, 0, None);
        frame_batch.submit_or_enqueue(queue, init_enc.finish(), std::iter::empty());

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

        self.atlases = Some(SurfaceCacheAtlases {
            atlas_size: clamped,
            emissive_format,
            _depth_tex: depth_tex,
            depth_view,
            _albedo_tex: albedo_tex,
            albedo_view,
            _normal_tex: normal_tex,
            normal_view,
            _emissive_tex: emissive_tex,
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
            copy_pipeline: None,
            copy_lighting_pipeline: None,
            copy_bgl: None,
            copy_quads_buf: None,
            copy_quads_bg: None,
            capture_view_buf: None,
            capture_view_bg: None,
            capture_rows_buf: None,
            capture_rows_bg: None,
        });
        true
    }

    fn evict_oldest_object(&mut self, protected: CardOwner) -> bool {
        let victim = self
            .resident_by_object
            .iter()
            .filter(|(&oid, _)| oid != protected)
            .min_by_key(|(_, mc)| mc.last_seen_frame)
            .map(|(&oid, _)| oid);
        let Some(oid) = victim else {
            return false;
        };
        if let Some(removed) = self.resident_by_object.remove(&oid) {
            for card in &removed.cards {
                for p in &card.pages {
                    self.allocator.free(p.rect);
                    self.free_page_state_slot(p.state_slot);
                }
            }
            return true;
        }
        false
    }

    fn alloc_with_eviction(
        &mut self,
        w: u32,
        h: u32,
        protected: CardOwner,
    ) -> Option<PhysicalRect> {
        if let Some(r) = self.allocator.alloc(w, h) {
            return Some(r);
        }
        for _ in 0..8 {
            if !self.evict_oldest_object(protected) {
                break;
            }
            if let Some(r) = self.allocator.alloc(w, h) {
                return Some(r);
            }
        }
        None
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
        rg11b10_renderable: bool,
        frame_batch: &mut FrameBatchState,
    ) -> bool {
        self.frame_counter = self.frame_counter.wrapping_add(1);
        let frame = self.frame_counter;
        let mut reallocated = self.ensure_atlases(
            device,
            queue,
            req.atlas_size,
            rg11b10_renderable,
            frame_batch,
        );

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
            if (flags & OBJ_FLAG_VISIBLE) == 0
                || (flags & OBJ_FLAG_TRANSPARENT) != 0
                || (scene.layer_masks[row] & cull_mask) == 0
            {
                continue;
            }
            if scene.skin_slots[row] != 0 {
                continue; // Skinned/deforming meshes use dynamic BLAS + Hit Lighting.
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
                for card in &removed.cards {
                    for p in &card.pages {
                        self.allocator.free(p.rect);
                        self.free_page_state_slot(p.state_slot);
                    }
                }
            }
        }

        // Detect dynamic scene light changes so direct lighting boosts refresh speed cleanly.
        let mut light_hash: u64 = 0xcbf2_9ce4_8422_2325 ^ (scene.lights.len() as u64);
        for l in &scene.lights {
            light_hash = (light_hash ^ u64::from(l.light_id)).wrapping_mul(0x0000_0100_0000_01b3);
            light_hash = (light_hash ^ u64::from(l.kind)).wrapping_mul(0x0000_0100_0000_01b3);
            light_hash = (light_hash ^ u64::from(l.cast_shadow)).wrapping_mul(0x0000_0100_0000_01b3);
            for &v in &[
                l.position[0],
                l.position[1],
                l.position[2],
                l.range,
                l.direction[0],
                l.direction[1],
                l.direction[2],
                l.intensity,
                l.color[0],
                l.color[1],
                l.color[2],
                l.outer_cone_cos,
            ] {
                light_hash =
                    (light_hash ^ u64::from(v.to_bits())).wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
        let lights_changed = light_hash != self.last_light_hash;
        self.last_light_hash = light_hash;

        // 2. Build / update ResidentMeshCards and allocate pages per object.
        for row in 0..obj_count {
            let object_id = scene.object_ids[row];
            let Some(&batch) = active_objects.get(&object_id) else {
                continue;
            };
            let mesh_id = scene.mesh_ids[row];
            let mat_id = scene.material_ids[row];
            let root = &scene.transforms[row];
            let sm_start = scene.submesh_start.get(row).copied().unwrap_or(0) as usize;
            let sm_count = scene.submesh_count.get(row).copied().unwrap_or(0) as usize;
            let mesh_ref = meshes.get(&mesh_id);
            let mesh_version = mesh_ref.map_or(0, |m| m.version);
            let card_template = mesh_ref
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
                .filter(|tpl| tpl.has_geometry && !tpl.cards.is_empty());
            let used_card_template = card_template.is_some();
            let tight_bounds = card_template
                .map(|tpl| tpl.local_bounds)
                .or_else(|| {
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
                });
            let (local_min, local_max, used_tight_bounds) = match tight_bounds {
                Some((mn, mx)) => (mn, mx, true),
                None => (scene.local_aabb_min[row], scene.local_aabb_max[row], false),
            };
            let mat_meta = scene.materials.get(mat_id).ok();
            let double_sided = mat_meta
                .map(|m| ((m.render_state_bits >> 3) & 3) == 0)
                .unwrap_or(false);
            let mat_sig = mat_meta.map_or(0u64, |m| {
                let resolved_card_shader = req
                    .custom_shader_by_queue
                    .get(&m.queue)
                    .copied()
                    .unwrap_or(req.default_card_shader_id);
                let mut h: u64 = 0xcbf2_9ce4_8422_2325;
                h = (h ^ u64::from(m.bind_group_generation)).wrapping_mul(0x0000_0100_0000_01b3);
                h = (h ^ u64::from(m.render_state_bits)).wrapping_mul(0x0000_0100_0000_01b3);
                h = (h ^ u64::from(m.queue)).wrapping_mul(0x0000_0100_0000_01b3);
                h = (h ^ u64::from(m.shader_program_id)).wrapping_mul(0x0000_0100_0000_01b3);
                h = (h ^ u64::from(resolved_card_shader)).wrapping_mul(0x0000_0100_0000_01b3);
                for &b in &m.param_bytes {
                    h = (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3);
                }
                h
            });
            // Resolve shared mesh and material metadata once per parent. Only rigid
            // member worlds produce cards, never the spatial batch's parent transform.
            let worlds = batch
                .into_iter()
                .flat_map(|b| crate::scene_gpu::batch_worlds(root, b))
                .chain(batch.is_none().then_some(*root));
            for (index, world_m) in worlds.enumerate() {
                let oid = CardOwner { object_id, member: batch.map(|_| index as u32) };
                let mut mat_sig = mat_sig;
                if let Some(b) = batch {
                    // Match the per-member inputs of the group 2 object record.
                    for word in [
                        b.write_instance_index as u32, b.param_y.to_bits(), b.param_z.to_bits(),
                    ] {
                        mat_sig = (mat_sig ^ u64::from(word)).wrapping_mul(0x0000_0100_0000_01b3);
                    }
                    if let Some(rgb) = b.colors.get(index) {
                        for channel in rgb {
                            mat_sig = (mat_sig ^ u64::from(channel.to_bits()))
                                .wrapping_mul(0x0000_0100_0000_01b3);
                        }
                    }
                }
                let c0 = [world_m[0], world_m[1], world_m[2]];
                let c1 = [world_m[4], world_m[5], world_m[6]];
                let c2 = [world_m[8], world_m[9], world_m[10]];
                let neg_det = dot3(cross3(c0, c1), c2) < 0.0;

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
                let viewer_dist = distance_point_to_box(req.camera_pos, tight_wmin, tight_wmax)
                    .max(SC_MIN_VIEWER_DIST_M);
                if viewer_dist > SC_CARD_MAX_DIST_M {
                    if let Some(removed) = self.resident_by_object.remove(&oid) {
                        for card in &removed.cards {
                            for p in &card.pages {
                                self.allocator.free(p.rect);
                                self.free_page_state_slot(p.state_slot);
                            }
                        }
                    }
                    continue;
                }

                let needs_rebuild = match self.resident_by_object.get(&oid) {
                    Some(existing) => {
                        existing.scene_epoch != scene.epoch
                            || existing.submesh_range != (sm_start, sm_count)
                            || existing.mesh_id != mesh_id
                            || existing.mesh_version != mesh_version
                            || existing.material_id != mat_id
                            || existing.material_sig != mat_sig
                            || existing.used_tight_bounds != used_tight_bounds
                            || existing.used_card_template != used_card_template
                            || !approx_eq_mat4(&existing.world_matrix, &world_m)
                            || (existing.cards.iter().any(|c| c.pages.is_empty())
                                && self.allocator.free_full_pages() > 0)
                    }
                    None => true,
                };

                if needs_rebuild {
                    if let Some(old) = self.resident_by_object.remove(&oid) {
                        for card in &old.cards {
                            for p in &card.pages {
                                self.allocator.free(p.rect);
                                self.free_page_state_slot(p.state_slot);
                            }
                        }
                    }
                    let mut entries: Vec<CardTemplateEntry> = Vec::with_capacity(12);
                    if let Some(tpl) = card_template {
                        let mut dir_has_card = [false; 6];
                        for &e in &tpl.cards {
                            let mapped_dir = if neg_det && (e.dir_index == 4 || e.dir_index == 5) {
                                e.dir_index ^ 1
                            } else {
                                e.dir_index
                            };
                            dir_has_card[(mapped_dir as usize).min(5)] = true;
                            entries.push(CardTemplateEntry {
                                dir_index: mapped_dir,
                                ..e
                            });
                        }
                        // For two-sided materials (e.g. thin curtains/foliage sheets), mirror
                        // opposite-facing cards into any unpopulated direction so both sides are
                        // captured without wasting slots on single-sided closed meshes.
                        if double_sided {
                            let base_len = entries.len();
                            for dir in 0..6u8 {
                                if dir_has_card[dir as usize] || entries.len() >= SC_MAX_CARDS_PER_MESH {
                                    continue;
                                }
                                let opp = dir ^ 1;
                                let mut mirrored_any = false;
                                for i in 0..base_len {
                                    if entries.len() >= SC_MAX_CARDS_PER_MESH {
                                        break;
                                    }
                                    if entries[i].dir_index == opp {
                                        let mut mirrored = entries[i];
                                        mirrored.dir_index = dir;
                                        entries.push(mirrored);
                                        mirrored_any = true;
                                    }
                                }
                                if !mirrored_any && entries.len() < SC_MAX_CARDS_PER_MESH {
                                    entries.push(CardTemplateEntry {
                                        dir_index: dir,
                                        is_split_layer: false,
                                        local_min,
                                        local_max,
                                    });
                                }
                            }
                        }
                    } else {
                        for axis_frame in &CARD_AXIS_FRAMES {
                            entries.push(CardTemplateEntry {
                                dir_index: axis_frame.dir_index as u8,
                                is_split_layer: false,
                                local_min,
                                local_max,
                            });
                        }
                    }

                    let mut cards = Vec::with_capacity(entries.len().min(SC_MAX_CARDS_PER_MESH));
                    let mut card_lookup = [0u32; 6];
                    let sz_signed = if neg_det { -scale[2] } else { scale[2] };
                    for entry in entries.into_iter().take(SC_MAX_CARDS_PER_MESH) {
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
                        let (bias_x, bias_y) = compute_res_level_xy_bias(local_ext[0], local_ext[1]);
                        let target_res = compute_target_res_level(
                            local_ext[0].max(local_ext[1]),
                            viewer_dist,
                            self.atlas_size,
                        );
                        let (res_x, res_y, pages_x, pages_y, page_w, page_h) =
                            compute_mip_desc(target_res, bias_x, bias_y);

                        let mut pages = Vec::with_capacity((pages_x * pages_y) as usize);
                        let mut all_ok = true;
                        for py in 0..pages_y {
                            for px in 0..pages_x {
                                if let Some(rect) = self.alloc_with_eviction(page_w, page_h, oid) {
                                    let card_uv_rect = compute_card_uv_rect(px, py, pages_x, pages_y);
                                    let state_slot = self.alloc_page_state_slot();
                                    pages.push(ResidentPage {
                                        rect,
                                        card_uv_rect,
                                        local_page_x: px,
                                        local_page_y: py,
                                        res_level_x: res_x,
                                        res_level_y: res_y,
                                        needs_capture: true,
                                        last_used_frame: frame,
                                        gpu_page_index: 0,
                                        state_slot,
                                    });
                                } else {
                                    all_ok = false;
                                    break;
                                }
                            }
                            if !all_ok {
                                break;
                            }
                        }
                        if !all_ok {
                            for p in &pages {
                                self.allocator.free(p.rect);
                                self.free_page_state_slot(p.state_slot);
                            }
                            pages.clear();
                        }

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
                            world_origin: card_world_origin,
                            world_axis_x: wx,
                            world_axis_y: wy,
                            world_axis_z: wz,
                            res_level_bias_x: bias_x,
                            res_level_bias_y: bias_y,
                            size_in_pages_x: if pages.is_empty() { 0 } else { pages_x },
                            size_in_pages_y: if pages.is_empty() { 0 } else { pages_y },
                            page_table_offset: 0,
                            pages,
                        });
                    }
                    self.resident_by_object.insert(
                        oid,
                        ResidentMeshCards {
                            scene_epoch: scene.epoch,
                            submesh_range: (sm_start, sm_count),
                            scene_row: row as u32,
                            mesh_id,
                            mesh_version,
                            material_id: mat_id,
                            material_sig: mat_sig,
                            world_matrix: world_m,
                            world_origin,
                            basis,
                            mostly_two_sided: double_sided,
                            neg_det,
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
                    existing.scene_row = row as u32;
                    existing.last_seen_frame = frame;
                    existing.viewer_dist = viewer_dist;
                }
            }
        }

        // 3. Pack deterministic GPU arrays (`s_mesh_cards`, `s_cards`, `s_card_pages`, `s_page_table`)
        //    and schedule up to `max_captures_per_frame` dirty pages into the transient `512x512` capture atlas.
        self.scratch_mesh_cards_bytes.clear();
        self.scratch_cards_bytes.clear();
        self.scratch_card_pages_bytes.clear();
        self.scratch_page_table_bytes.clear();

        let max_captures = if req.max_captures_per_frame == 0 {
            SC_DEFAULT_MAX_CAPTURES_PER_FRAME
        } else {
            req.max_captures_per_frame
        };
        let inv_atlas = 1.0 / (self.atlas_size as f32);

        let mut ordered_oids: Vec<CardOwner> = self.resident_by_object.keys().copied().collect();
        // Order nearest-to-camera first (stable tie-break by oid) so close surfaces capture on Frame 0-1.
        ordered_oids.sort_unstable_by(|a, b| {
            let da = self
                .resident_by_object
                .get(a)
                .map_or(f32::INFINITY, |m| m.viewer_dist);
            let db = self
                .resident_by_object
                .get(b)
                .map_or(f32::INFINITY, |m| m.viewer_dist);
            da.total_cmp(&db).then_with(|| a.cmp(b))
        });

        let mut total_mesh_cards = 0u32;
        let mut total_cards = 0u32;
        let mut total_pages = 0u32;
        let mut page_table_cursor = 0u32;

        for oid in ordered_oids {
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

            for card in &mut mc.cards {
                let card_idx = total_cards;
                total_cards += 1;
                let has_pages = !card.pages.is_empty();
                let pt_off = page_table_cursor;
                card.page_table_offset = pt_off;
                let pt_count = card.size_in_pages_x * card.size_in_pages_y;
                page_table_cursor += pt_count;

                let mut pt_entries: Vec<[u32; 2]> = vec![[0, 0]; pt_count as usize];
                for page in &mut card.pages {
                    let page_idx = total_pages;
                    total_pages += 1;
                    page.gpu_page_index = page_idx;
                    page.last_used_frame = frame;

                    // Schedule capture if dirty and within per-frame capture & 512x512 atlas budget.
                    let mut just_captured = false;
                    if page.needs_capture
                        && (self.pending_captures.len() as u32) < max_captures
                        && card_shader_id != 0
                    {
                        if let Some(cap_rect) =
                            self.capture_allocator.alloc(page.rect.w, page.rect.h)
                        {
                            page.needs_capture = false;
                            just_captured = true;
                            self.pending_captures.push(PendingCardCapture {
                                scene_row: mc.scene_row,
                                batch_offset,
                                mesh_id: mc.mesh_id,
                                material_id: mc.material_id,
                                material_queue: mat_queue,
                                card_shader_id,
                                render_state_bits: capture_rs_bits,
                                vertex_layout_id,
                                submeshes: submeshes_slice.clone(),
                                capture_rect: cap_rect,
                                physical_rect: page.rect,
                                card_uv_rect: page.card_uv_rect,
                                world_origin: card.world_origin,
                                world_axis_x: card.world_axis_x,
                                world_axis_y: card.world_axis_y,
                                world_axis_z: card.world_axis_z,
                                local_extent: card.local_extent,
                                cached_pre_exposure: req.cached_pre_exposure,
                                gpu_page_index: page_idx,
                            });
                        }
                    }

                    // Pack UE O(1) Flattened PageTable entry only once captured (uncaptured deferred
                    // pages stay [0, 0] so rays never sample stale texels from a previous slot owner).
                    if !page.needs_capture {
                        // x = bias_x/8 [0:11] | (bias_y/8 [12:23]) | (res_x [24:27]) | (res_y [28:31])
                        let bx = (page.rect.x / SC_MIN_CARD_RESOLUTION) & 0xFFF;
                        let by = (page.rect.y / SC_MIN_CARD_RESOLUTION) & 0xFFF;
                        let pt_word0 = bx
                            | (by << 12)
                            | ((page.res_level_x & 0xF) << 24)
                            | ((page.res_level_y & 0xF) << 28);
                        let slot =
                            (page.local_page_x + page.local_page_y * card.size_in_pages_x) as usize;
                        if slot < pt_entries.len() {
                            pt_entries[slot] = [pt_word0, page_idx];
                        }
                    }

                    // Pack GpuCardPageData (64B)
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
                    push_u32(&mut self.scratch_card_pages_bytes, card_idx);
                    push_u32(&mut self.scratch_card_pages_bytes, pt_off);
                    push_u32(&mut self.scratch_card_pages_bytes, size_xy);
                    push_u32(&mut self.scratch_card_pages_bytes, tiles_xy);
                    for f in page.card_uv_rect {
                        push_f32(&mut self.scratch_card_pages_bytes, f);
                    }
                    for f in atlas_uv {
                        push_f32(&mut self.scratch_card_pages_bytes, f);
                    }
                    // temporal: [state_slot, phys_xy_packed, page_flags, viewer_dist_cm]
                    let phys_xy = (page.rect.x & 0xFFFF) | ((page.rect.y & 0xFFFF) << 16);
                    let mut page_flags = 0u32;
                    if just_captured {
                        page_flags |= SC_PAGE_FLAG_JUST_CAPTURED;
                    } else if page.needs_capture {
                        page_flags |= SC_PAGE_FLAG_UNCAPTURED;
                    }
                    if lights_changed {
                        page_flags |= SC_PAGE_FLAG_LIGHT_DIRTY;
                    }
                    let dist_cm = (mc.viewer_dist.clamp(0.0, 65000.0) * 100.0) as u32;
                    push_u32(&mut self.scratch_card_pages_bytes, page.state_slot);
                    push_u32(&mut self.scratch_card_pages_bytes, phys_xy);
                    push_u32(&mut self.scratch_card_pages_bytes, page_flags);
                    push_u32(&mut self.scratch_card_pages_bytes, dist_cm);
                }

                for e in &pt_entries {
                    push_u32(&mut self.scratch_page_table_bytes, e[0]);
                    push_u32(&mut self.scratch_page_table_bytes, e[1]);
                }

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
                    | ((card.dir_index & 0xF) << 16)
                    | if has_pages { 1u32 << 24 } else { 0 };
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
                    | (0xFFFFu32 << 16);
                push_u32(&mut self.scratch_cards_bytes, size_pages_xy);
                push_u32(&mut self.scratch_cards_bytes, pt_off);
                push_u32(&mut self.scratch_cards_bytes, bias_flags);
                push_u32(&mut self.scratch_cards_bytes, mc.scene_row);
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
            occupied_texels: self.allocator.occupied_texels(),
            total_texels: self.allocator.total_texels(),
        };
        reallocated
    }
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

/// Exact UE target ResLevel from distance & texel density (`LumenSceneRendering.cpp:746-816`).
pub fn compute_target_res_level(max_extent_m: f32, viewer_dist_m: f32, atlas_size: u32) -> u32 {
    let max_card_res = SC_CARD_MAX_RES_TEXELS
        .min(atlas_size)
        .max(SC_MIN_CARD_RESOLUTION);
    let projected = (SC_TEXEL_DENSITY_SCALE * max_extent_m
        / viewer_dist_m.max(SC_MIN_VIEWER_DIST_M))
    .min(SC_MAX_TEXEL_DENSITY_PER_M * max_extent_m);
    let snapped = (projected.trunc().max(SC_MIN_CARD_RESOLUTION as f32) as u32)
        .min(max_card_res)
        .next_power_of_two()
        .clamp(SC_MIN_CARD_RESOLUTION, max_card_res);
    (31 - snapped.leading_zeros()).clamp(SC_MIN_RES_LEVEL, SC_MAX_RES_LEVEL)
}

/// Exact UE `FLumenCard::GetMipMapDesc` (`LumenMeshCards.cpp:1380-1413`).
/// Returns `(res_level_x, res_level_y, size_in_pages_x, size_in_pages_y, page_w, page_h)`.
pub fn compute_mip_desc(
    res_level: u32,
    bias_x: u32,
    bias_y: u32,
) -> (u32, u32, u32, u32, u32, u32) {
    let mut rx = res_level
        .saturating_sub(bias_x)
        .clamp(SC_MIN_RES_LEVEL, SC_MAX_RES_LEVEL);
    let mut ry = res_level
        .saturating_sub(bias_y)
        .clamp(SC_MIN_RES_LEVEL, SC_MAX_RES_LEVEL);
    if rx > SC_SUB_ALLOC_RES_LEVEL || ry > SC_SUB_ALLOC_RES_LEVEL {
        rx = rx.max(SC_SUB_ALLOC_RES_LEVEL);
        ry = ry.max(SC_SUB_ALLOC_RES_LEVEL);
        let px = 1u32 << (rx - SC_SUB_ALLOC_RES_LEVEL);
        let py = 1u32 << (ry - SC_SUB_ALLOC_RES_LEVEL);
        (rx, ry, px, py, SC_PHYSICAL_PAGE_SIZE, SC_PHYSICAL_PAGE_SIZE)
    } else {
        (rx, ry, 1, 1, 1u32 << rx, 1u32 << ry)
    }
}

/// Exact UE `ReallocVirtualSurface` interior 0.5-texel `CardUVRect` expansion (`LumenScene.cpp:1811-1835`).
pub fn compute_card_uv_rect(px: u32, py: u32, pages_x: u32, pages_y: u32) -> [f32; 4] {
    let ux = 1.0 / (pages_x.max(1) as f32);
    let uy = 1.0 / (pages_y.max(1) as f32);
    let border_u = 0.5
        * ((SC_PHYSICAL_PAGE_SIZE - SC_VIRTUAL_PAGE_SIZE) as f32)
        * (ux / SC_PHYSICAL_PAGE_SIZE as f32);
    let border_v = 0.5
        * ((SC_PHYSICAL_PAGE_SIZE - SC_VIRTUAL_PAGE_SIZE) as f32)
        * (uy / SC_PHYSICAL_PAGE_SIZE as f32);
    let mut min_u = px as f32 * ux;
    let mut max_u = (px + 1) as f32 * ux;
    let mut min_v = py as f32 * uy;
    let mut max_v = (py + 1) as f32 * uy;
    if px > 0 {
        min_u -= border_u;
    }
    if px + 1 < pages_x {
        max_u += border_u;
    }
    if py > 0 {
        min_v -= border_v;
    }
    if py + 1 < pages_y {
        max_v += border_v;
    }
    [min_u, min_v, max_u, max_v]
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
            for i in 0..custom_count {
                let base = cursor + 8 + i * 2;
                if base + 1 < cursor + word_len {
                    let q = (phys_cmds[base] & 0xFFFF) as u16;
                    let sid = phys_cmds[base + 1];
                    custom_shader_by_queue.insert(q, sid);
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
            });
        }
        cursor += word_len;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allocator_full_pages_and_sub_bins_recycle_without_leaks() {
        let mut alloc = SurfaceCacheAllocator::new(256, 256); // 4 full 128x128 pages
        assert_eq!(alloc.free_full_pages(), 4);
        assert_eq!(alloc.total_texels(), 256 * 256);

        // Allocate 1 full page + 4 sub-pages (64x64 fits 4 per 128x128 page) + 16 tiny (32x32)
        let full = alloc.alloc(128, 128).expect("full page");
        assert_eq!(alloc.free_full_pages(), 3);
        let mut subs64 = Vec::new();
        for _ in 0..4 {
            subs64.push(alloc.alloc(64, 64).expect("64x64 sub-page"));
        }
        assert_eq!(alloc.free_full_pages(), 2);
        let mut subs32 = Vec::new();
        for _ in 0..16 {
            subs32.push(alloc.alloc(32, 32).expect("32x32 sub-page"));
        }
        assert_eq!(alloc.free_full_pages(), 1);
        assert_eq!(alloc.occupied_texels(), 3 * 128 * 128);

        // Free all sub-pages and confirm backing full pages return cleanly.
        for r in subs64 {
            alloc.free(r);
        }
        assert_eq!(alloc.free_full_pages(), 2);
        for r in subs32 {
            alloc.free(r);
        }
        assert_eq!(alloc.free_full_pages(), 3);
        alloc.free(full);
        assert_eq!(alloc.free_full_pages(), 4);
        assert_eq!(alloc.occupied_texels(), 0);
    }

    #[test]
    fn card_axis_frames_are_right_handed_and_match_shuffle_axes() {
        let v = [1.5f32, -2.25, 3.75];
        for f in &CARD_AXIS_FRAMES {
            // Verify right-handed X x Y == Z.
            let c = cross3(f.axis_x, f.axis_y);
            assert!((c[0] - f.axis_z[0]).abs() < 1e-6);
            assert!((c[1] - f.axis_z[1]).abs() < 1e-6);
            assert!((c[2] - f.axis_z[2]).abs() < 1e-6);
            // Verify shuffle_card_axes matches dot products with AxisX/Y/Z.
            let s = shuffle_card_axes(v, f.packed_axes);
            assert!((s[0] - dot3(v, f.axis_x)).abs() < 1e-6);
            assert!((s[1] - dot3(v, f.axis_y)).abs() < 1e-6);
            assert!((s[2] - dot3(v, f.axis_z)).abs() < 1e-6);
        }
    }

    #[test]
    fn interior_card_uv_rect_expands_only_interior_edges_by_half_texel() {
        // 1x1 card: zero border expansion
        assert_eq!(compute_card_uv_rect(0, 0, 1, 1), [0.0, 0.0, 1.0, 1.0]);
        // 2x2 card: page (0,0) expands right & bottom only
        let r00 = compute_card_uv_rect(0, 0, 2, 2);
        let b = 0.5 * (0.5 / 128.0);
        assert_eq!(r00[0], 0.0);
        assert_eq!(r00[1], 0.0);
        assert!((r00[2] - (0.5 + b)).abs() < 1e-7);
        assert!((r00[3] - (0.5 + b)).abs() < 1e-7);
        // Page (1,1) expands left & top only
        let r11 = compute_card_uv_rect(1, 1, 2, 2);
        assert!((r11[0] - (0.5 - b)).abs() < 1e-7);
        assert!((r11[1] - (0.5 - b)).abs() < 1e-7);
        assert_eq!(r11[2], 1.0);
        assert_eq!(r11[3], 1.0);
    }

    #[test]
    fn mip_desc_matches_ue_sub_allocation_threshold() {
        // ResLevel 6 (64x64) with bias (0, 1) => 64x32 single sub-allocated page
        assert_eq!(compute_mip_desc(6, 0, 1), (6, 5, 1, 1, 64, 32));
        // ResLevel 8 (256x256) with bias (0, 2) => clamped to >=7 on Y => 2x1 full 128x128 pages
        assert_eq!(compute_mip_desc(8, 0, 2), (8, 7, 2, 1, 128, 128));
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn single_owner(object_id: u32) -> CardOwner {
        CardOwner { object_id, member: None }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn build_test_scene_range(ids: std::ops::Range<u32>, x_offset: f32) -> RetainedRenderScene {
        let mut scene = RetainedRenderScene::new();
        for (idx, oid) in ids.enumerate() {
            let x = x_offset + (idx as f32) * 3.0;
            scene.object_ids.push(oid);
            scene.mesh_ids.push(1);
            scene.submesh_start.push(0);
            scene.submesh_count.push(1);
            scene.material_ids.push(1);
            scene.layer_masks.push(1);
            scene.obj_flags.push(OBJ_FLAG_VISIBLE);
            scene.skin_slots.push(0);
            scene.queues.push(1000);
            scene.entity_orders.push(0);
            scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
            scene.local_aabb_max.push([1.0, 1.0, 1.0]);
            scene.transforms.push([
                1.0, 0.0, 0.0, 0.0, //
                0.0, 1.0, 0.0, 0.0, //
                0.0, 0.0, 1.0, 0.0, //
                x, 0.0, 0.0, 1.0,
            ]);
            scene.world_aabb_min.push([x - 1.0, -1.0, -1.0]);
            scene.world_aabb_max.push([x + 1.0, 1.0, 1.0]);
            scene.draw_params.push([0.0; 8]);
        }
        scene
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn pack_u32x4(words: [u32; 4]) -> [u8; 16] {
        let mut out = [0u8; 16];
        for (i, w) in words.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
        out
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn encode_gpu_stamp_slots(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        dst: &wgpu::Buffer,
        slots: &[(u32, [u32; 4])],
    ) -> (wgpu::CommandBuffer, wgpu::Buffer) {
        let byte_len = (slots.len() * 16).max(16) as u64;
        let src = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.sc.gpu_stamp_src"),
            size: byte_len,
            usage: wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let mut bytes = Vec::with_capacity(byte_len as usize);
        for &(_, w) in slots {
            bytes.extend_from_slice(&pack_u32x4(w));
        }
        if !bytes.is_empty() {
            queue.write_buffer(&src, 0, &bytes);
        }
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.sc.gpu_stamp_enc"),
        });
        for (idx, &(slot, _)) in slots.iter().enumerate() {
            enc.copy_buffer_to_buffer(&src, (idx * 16) as u64, dst, u64::from(slot) * 16, 16);
        }
        (enc.finish(), src)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn readback_u32_words(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        buf: &wgpu::Buffer,
        num_words: usize,
    ) -> Vec<u32> {
        let byte_len = (num_words * 4) as u64;
        let staging = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.sc.readback"),
            size: byte_len,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.sc.readback.enc"),
        });
        enc.copy_buffer_to_buffer(buf, 0, &staging, 0, byte_len);
        queue.submit(std::iter::once(enc.finish()));
        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = device.poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: None,
        });
        rx.recv().expect("map recv").expect("map ok");
        let data = slice.get_mapped_range().expect("mapped range");
        let words: Vec<u32> = data
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        drop(data);
        staging.unmap();
        staging.destroy();
        words
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn mesh_cards_follow_retained_members_across_layout_and_reuse() {
        let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
            return;
        };
        let meshes = SlotVec::new();
        let req = SurfaceCachePrepareRequest {
            atlas_size: 1024,
            default_card_shader_id: 1,
            camera_pos: [0.0; 3],
            cached_pre_exposure: 1.0,
            max_captures_per_frame: 64,
            custom_shader_by_queue: HashMap::new(),
        };
        let mut scene = build_test_scene_range(1..3, 2.0);
        let mut first = scene.transforms[0];
        first[12] = 1.0;
        let mut second = first;
        second[12] = 4.0;
        scene.instance_batches.insert(
            1,
            forgeax_render_kernel_core::scene::InstanceBatch {
                count: 2,
                batch_row_offset: 3,
                batch_row_capacity: 3,
                dirty: true,
                matrices_local: true,
                write_instance_index: false,
                param_y: 0.0,
                param_z: 0.0,
                matrices: vec![first, second],
                colors: Vec::new(),
            },
        );
        scene.total_batch_instances = 6;
        let mut stage = |scene: &RetainedRenderScene| {
            let cache = &mut exec.surface_cache;
            cache.stage_from_scene(
                &exec.device,
                &exec.queue,
                &meshes,
                scene,
                &req,
                1,
                true,
                &mut exec.frame_batch,
            );
            let mut groups = vec![None; cache.row_to_mesh_cards().len()];
            for group in cache.resident_by_object.values() {
                let index = cache
                    .row_to_mesh_cards()
                    .iter()
                    .position(|&i| i == group.gpu_mesh_cards_index)
                    .unwrap();
                assert!(groups[index].is_none());
                groups[index] = Some((group.world_origin[0], group.material_id));
            }
            assert_eq!(
                cache
                    .row_to_mesh_cards()
                    .iter()
                    .filter(|&&i| i != SC_INVALID_MESH_CARDS)
                    .count(),
                cache.resident_by_object.len(),
            );
            let slots: Vec<_> = cache
                .resident_by_object
                .values()
                .flat_map(|g| &g.cards)
                .flat_map(|c| c.pages.iter().map(|p| p.state_slot))
                .chain(cache.free_page_state_slots.iter().copied())
                .collect();
            assert_eq!(slots.len(), cache.next_page_state_slot as usize);
            assert_eq!(
                slots.iter().collect::<std::collections::HashSet<_>>().len(),
                slots.len()
            );
            let mut captures: Vec<_> = cache
                .pending_captures()
                .iter()
                .map(|c| (c.scene_row, c.batch_offset))
                .collect();
            captures.sort_unstable();
            captures.dedup();
            (groups, captures)
        };
        let mut expected = vec![None; 8];
        expected[1] = Some((5.0, 1));
        expected[5] = Some((3.0, 1));
        expected[6] = Some((6.0, 1));
        let (groups, captures) = stage(&scene);
        assert_eq!(groups, expected);
        assert_eq!(captures, [(0, Some(3)), (0, Some(4)), (1, None)]);

        // A moved range must release its old addresses even without a transform edit.
        let batch = scene.instance_batches.get_mut(&1).unwrap();
        batch.batch_row_offset = 0;
        expected.swap(5, 2);
        expected.swap(6, 3);
        let (groups, captures) = stage(&scene);
        assert_eq!(groups, expected);
        assert!(captures.is_empty());

        // Per-instance shading edits invalidate only the affected member.
        let batch = scene.instance_batches.get_mut(&1).unwrap();
        batch.colors = vec![[1.0; 3]; 2];
        assert_eq!(stage(&scene).1, [(0, Some(0)), (0, Some(1))]);
        scene.instance_batches.get_mut(&1).unwrap().colors[1][0] = 0.25;
        assert_eq!(stage(&scene).1, [(0, Some(1))]);

        let batch = scene.instance_batches.get_mut(&1).unwrap();
        batch.matrices_local = false;
        batch.matrices.truncate(1);
        batch.colors.truncate(1);
        batch.count = 1;
        scene.material_ids[0] = 2;
        expected[2] = Some((1.0, 2));
        expected[3] = None;
        assert_eq!(stage(&scene).0, expected);
        scene.layer_masks[0] = 0;
        expected[2] = None;
        assert_eq!(stage(&scene).0, expected);

        // Force pressure with more full pages than the atlas can hold. Any
        // admitted member must still own its exact transform, irrespective of
        // which entries the allocator retains.
        scene.layer_masks[0] = 1;
        scene.layer_masks[1] = 0;
        let batch = scene.instance_batches.get_mut(&1).unwrap();
        batch.count = 33;
        batch.batch_row_capacity = 33;
        scene.total_batch_instances = 33;
        batch.matrices = (0..33)
            .map(|i| {
                let mut m = first;
                m[0] = 4.0;
                m[5] = 4.0;
                m[10] = 4.0;
                m[12] = i as f32 * 0.125;
                m
            })
            .collect();
        let groups = stage(&scene).0;
        assert_eq!(&groups[..2], &[None, None]);
        let admitted = groups.iter().flatten().count();
        assert!(admitted > 0 && admitted < 33);
        for (i, group) in groups[2..].iter().enumerate() {
            if let Some(value) = group {
                assert_eq!(*value, (i as f32 * 0.125, 2));
            }
        }

        scene.layer_masks[1] = 1;
        scene.instance_batches.clear();
        scene.total_batch_instances = 0;
        assert_eq!(stage(&scene).0, [Some((2.0, 2)), Some((5.0, 1))]);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn page_state_grow_outside_batch_preserves_data_without_validation_error() {
        let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
            return;
        };
        let meshes = SlotVec::new();
        let req = SurfaceCachePrepareRequest {
            atlas_size: 1024,
            default_card_shader_id: 1,
            camera_pos: [0.0, 0.0, 0.0],
            cached_pre_exposure: 1.0,
            max_captures_per_frame: 64,
            custom_shader_by_queue: HashMap::new(),
        };

        // Frame 1: objects 1..5 (4 objects * 6 cards = 24 pages) -> page_state_capacity = 64.
        let scene_small = build_test_scene_range(1..5, 0.0);
        let scope1 = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene_small,
            &req,
            0xFFFF_FFFF,
            true,
            &mut exec.frame_batch,
        );
        exec.poll_device_sync();
        assert!(pollster::block_on(scope1.pop()).is_none());
        assert_eq!(exec.surface_cache.page_state_capacity, 64);

        let keep_slot = exec.surface_cache.resident_by_object[&single_owner(1)].cards[0].pages[0].state_slot;
        let recycle_slot = exec.surface_cache.resident_by_object[&single_owner(2)].cards[0].pages[0].state_slot;

        // Stamp sentinel GPU values into both slots before growth.
        let sentinel: [u32; 4] = [0x1122_3344, 0x5566_7788, 0x99AA_BBCC, 0xDEAD_BEEF];
        let old_buf = exec
            .surface_cache
            .page_state_buffer()
            .expect("page_state_buf created");
        exec.queue
            .write_buffer(old_buf, u64::from(keep_slot) * 16, &pack_u32x4(sentinel));
        exec.queue.write_buffer(
            old_buf,
            u64::from(recycle_slot) * 16,
            &pack_u32x4(sentinel),
        );
        exec.queue.submit(std::iter::empty());
        exec.poll_device_sync();

        // Frame 2 (outside batch): remove object 2 (freeing `recycle_slot`) and add objects 5..20
        // so `recycle_slot` is recycled (dirty) AND capacity grows 64 -> 128 outside any batch.
        let mut scene_grow = build_test_scene_range(1..2, 0.0);
        let tail = build_test_scene_range(3..20, 6.0);
        scene_grow.object_ids.extend(tail.object_ids);
        scene_grow.mesh_ids.extend(tail.mesh_ids);
        scene_grow.submesh_start.extend(tail.submesh_start);
        scene_grow.submesh_count.extend(tail.submesh_count);
        scene_grow.material_ids.extend(tail.material_ids);
        scene_grow.layer_masks.extend(tail.layer_masks);
        scene_grow.obj_flags.extend(tail.obj_flags);
        scene_grow.skin_slots.extend(tail.skin_slots);
        scene_grow.queues.extend(tail.queues);
        scene_grow.entity_orders.extend(tail.entity_orders);
        scene_grow.local_aabb_min.extend(tail.local_aabb_min);
        scene_grow.local_aabb_max.extend(tail.local_aabb_max);
        scene_grow.transforms.extend(tail.transforms);
        scene_grow.world_aabb_min.extend(tail.world_aabb_min);
        scene_grow.world_aabb_max.extend(tail.world_aabb_max);
        scene_grow.draw_params.extend(tail.draw_params);

        let scope2 = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let reallocated = exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene_grow,
            &req,
            0xFFFF_FFFF,
            true,
            &mut exec.frame_batch,
        );
        exec.poll_device_sync();
        let val_err = pollster::block_on(scope2.pop());
        assert!(
            val_err.is_none(),
            "page_state growth outside batch must not trigger wgpu validation error: {val_err:?}"
        );
        assert!(reallocated);
        assert!(exec.surface_cache.page_state_capacity >= 128);

        let new_buf = exec
            .surface_cache
            .page_state_buffer()
            .expect("grown page_state_buf");
        let words = readback_u32_words(&exec.device, &exec.queue, new_buf, 128 * 4);
        let k = (keep_slot as usize) * 4;
        let r = (recycle_slot as usize) * 4;
        assert_eq!(
            &words[k..k + 4],
            &sentinel,
            "live slot must survive growth copy"
        );
        assert_eq!(
            &words[r..r + 4],
            &[0, 0, 0, 0],
            "recycled dirty slot must be zeroed after growth copy"
        );
        assert_eq!(
            &words[64 * 4..64 * 4 + 4],
            &[0, 0, 0, 0],
            "newly grown slots must be zeroed"
        );
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn page_state_grow_inside_batch_preserves_prior_subframe_writes_and_defers_destroy() {
        let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
            return;
        };
        let meshes = SlotVec::new();
        let req = SurfaceCachePrepareRequest {
            atlas_size: 1024,
            default_card_shader_id: 1,
            camera_pos: [0.0, 0.0, 0.0],
            cached_pre_exposure: 1.0,
            max_captures_per_frame: 64,
            custom_shader_by_queue: HashMap::new(),
        };

        // Warm initial surface cache (objects 1..5 -> 24 pages, capacity 64).
        let scene_init = build_test_scene_range(1..5, 0.0);
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene_init,
            &req,
            0xFFFF_FFFF,
            true,
            &mut exec.frame_batch,
        );
        exec.poll_device_sync();
        assert_eq!(exec.surface_cache.page_state_capacity, 64);
        let keep_slot = exec.surface_cache.resident_by_object[&single_owner(1)].cards[0].pages[0].state_slot;
        let recycle_slot = exec.surface_cache.resident_by_object[&single_owner(2)].cards[0].pages[0].state_slot;

        // Open nested frame batch (`depth = 2`).
        exec.begin_frame_batch();
        exec.begin_frame_batch();

        // Sub-frame 1: record an UNSUBMITTED GPU write into `old_buf` (`keep_slot` and `recycle_slot`).
        let subframe1_sentinel: [u32; 4] = [0xA1B2_C3D4, 0x1357_2468, 0xCAFE_BABE, 0x0BAD_F00D];
        let old_buf_ref = exec
            .surface_cache
            .page_state_buffer()
            .expect("initial page_state_buf");
        let (subframe1_cb, stamp_src) = encode_gpu_stamp_slots(
            &exec.device,
            &exec.queue,
            old_buf_ref,
            &[
                (keep_slot, subframe1_sentinel),
                (recycle_slot, subframe1_sentinel),
            ],
        );
        exec.frame_batch.command_buffers.push(subframe1_cb);
        exec.frame_batch.deferred_destroy_buffers.push(stamp_src);

        // Sub-frame 2 (still in batch): retire object 2 (freeing `recycle_slot`) and expand scene
        // to force `page_state_buf` growth 64 -> 128 inside the batch.
        let mut scene_sub2 = build_test_scene_range(1..2, 0.0);
        let tail = build_test_scene_range(3..20, 6.0);
        scene_sub2.object_ids.extend(tail.object_ids);
        scene_sub2.mesh_ids.extend(tail.mesh_ids);
        scene_sub2.submesh_start.extend(tail.submesh_start);
        scene_sub2.submesh_count.extend(tail.submesh_count);
        scene_sub2.material_ids.extend(tail.material_ids);
        scene_sub2.layer_masks.extend(tail.layer_masks);
        scene_sub2.obj_flags.extend(tail.obj_flags);
        scene_sub2.skin_slots.extend(tail.skin_slots);
        scene_sub2.queues.extend(tail.queues);
        scene_sub2.entity_orders.extend(tail.entity_orders);
        scene_sub2.local_aabb_min.extend(tail.local_aabb_min);
        scene_sub2.local_aabb_max.extend(tail.local_aabb_max);
        scene_sub2.transforms.extend(tail.transforms);
        scene_sub2.world_aabb_min.extend(tail.world_aabb_min);
        scene_sub2.world_aabb_max.extend(tail.world_aabb_max);
        scene_sub2.draw_params.extend(tail.draw_params);

        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene_sub2,
            &req,
            0xFFFF_FFFF,
            true,
            &mut exec.frame_batch,
        );
        // Grow command buffer MUST be queued strictly AFTER sub-frame 1, and old_buf MUST be deferred.
        assert!(exec.frame_batch.command_buffers.len() >= 2);
        assert!(exec.frame_batch.deferred_destroy_buffers.len() >= 2);

        // Inner end_frame_batch must NOT submit or destroy yet.
        exec.end_frame_batch();
        assert_eq!(exec.frame_batch.depth, 1);
        assert!(exec.frame_batch.deferred_destroy_buffers.len() >= 2);

        // Outer end_frame_batch submits Sub-frame 1 -> Grow/Copy/Clear in strict GPU order.
        let val_scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
        exec.end_frame_batch();
        exec.poll_device_sync();
        let val_err = pollster::block_on(val_scope.pop());
        assert!(
            val_err.is_none(),
            "in-batch page_state growth must submit cleanly without validation errors: {val_err:?}"
        );
        assert!(exec.frame_batch.deferred_destroy_buffers.is_empty());

        let new_buf = exec
            .surface_cache
            .page_state_buffer()
            .expect("grown page_state_buf");
        let words = readback_u32_words(&exec.device, &exec.queue, new_buf, 128 * 4);
        let k = (keep_slot as usize) * 4;
        let r = (recycle_slot as usize) * 4;
        assert_eq!(
            &words[k..k + 4],
            &subframe1_sentinel,
            "Sub-frame 1 GPU writes to old_buf must execute BEFORE in-batch growth copy"
        );
        assert_eq!(
            &words[r..r + 4],
            &[0, 0, 0, 0],
            "Recycled dirty slot must be zeroed AFTER in-batch growth copy"
        );
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn page_state_dirty_slot_clear_inside_batch_orders_after_prior_subframe() {
        let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
            return;
        };
        let meshes = SlotVec::new();
        let req = SurfaceCachePrepareRequest {
            atlas_size: 1024,
            default_card_shader_id: 1,
            camera_pos: [0.0, 0.0, 0.0],
            cached_pre_exposure: 1.0,
            max_captures_per_frame: 64,
            custom_shader_by_queue: HashMap::new(),
        };

        let scene_init = build_test_scene_range(1..4, 0.0);
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene_init,
            &req,
            0xFFFF_FFFF,
            true,
            &mut exec.frame_batch,
        );
        exec.poll_device_sync();
        let keep_slot = exec.surface_cache.resident_by_object[&single_owner(1)].cards[0].pages[0].state_slot;
        let recycle_slot = exec.surface_cache.resident_by_object[&single_owner(2)].cards[0].pages[0].state_slot;

        exec.begin_frame_batch();
        let sentinel: [u32; 4] = [0x4242_4242, 0x1111_2222, 0x3333_4444, 0x5555_6666];
        let buf_ref = exec.surface_cache.page_state_buffer().unwrap();
        let (sub1_cb, src_buf) = encode_gpu_stamp_slots(
            &exec.device,
            &exec.queue,
            buf_ref,
            &[(keep_slot, sentinel), (recycle_slot, sentinel)],
        );
        exec.frame_batch.command_buffers.push(sub1_cb);
        exec.frame_batch.deferred_destroy_buffers.push(src_buf);

        // Sub-frame 2: remove object 2, add object 5 (reuses `recycle_slot` without growth).
        let mut scene_sub2 = build_test_scene_range(1..2, 0.0);
        let obj3 = build_test_scene_range(3..4, 6.0);
        let obj5 = build_test_scene_range(5..6, 9.0);
        for extra in [obj3, obj5] {
            scene_sub2.object_ids.extend(extra.object_ids);
            scene_sub2.mesh_ids.extend(extra.mesh_ids);
            scene_sub2.submesh_start.extend(extra.submesh_start);
            scene_sub2.submesh_count.extend(extra.submesh_count);
            scene_sub2.material_ids.extend(extra.material_ids);
            scene_sub2.layer_masks.extend(extra.layer_masks);
            scene_sub2.obj_flags.extend(extra.obj_flags);
            scene_sub2.skin_slots.extend(extra.skin_slots);
            scene_sub2.queues.extend(extra.queues);
            scene_sub2.entity_orders.extend(extra.entity_orders);
            scene_sub2.local_aabb_min.extend(extra.local_aabb_min);
            scene_sub2.local_aabb_max.extend(extra.local_aabb_max);
            scene_sub2.transforms.extend(extra.transforms);
            scene_sub2.world_aabb_min.extend(extra.world_aabb_min);
            scene_sub2.world_aabb_max.extend(extra.world_aabb_max);
            scene_sub2.draw_params.extend(extra.draw_params);
        }

        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene_sub2,
            &req,
            0xFFFF_FFFF,
            true,
            &mut exec.frame_batch,
        );
        assert_eq!(exec.surface_cache.page_state_capacity, 64);

        let val_scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
        exec.end_frame_batch();
        exec.poll_device_sync();
        assert!(pollster::block_on(val_scope.pop()).is_none());

        let words = readback_u32_words(
            &exec.device,
            &exec.queue,
            exec.surface_cache.page_state_buffer().unwrap(),
            64 * 4,
        );
        let k = (keep_slot as usize) * 4;
        let r = (recycle_slot as usize) * 4;
        assert_eq!(&words[k..k + 4], &sentinel);
        assert_eq!(
            &words[r..r + 4],
            &[0, 0, 0, 0],
            "in-batch dirty slot clear must run AFTER sub-frame 1 write, not before via queue.write_buffer"
        );
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn surface_cache_atlas_resize_inside_batch_and_abort_retires_cleanly() {
        let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
            return;
        };
        let meshes = SlotVec::new();
        let req_1024 = SurfaceCachePrepareRequest {
            atlas_size: 1024,
            default_card_shader_id: 1,
            camera_pos: [0.0, 0.0, 0.0],
            cached_pre_exposure: 1.0,
            max_captures_per_frame: 64,
            custom_shader_by_queue: HashMap::new(),
        };
        let scene_small = build_test_scene_range(1..5, 0.0);
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene_small,
            &req_1024,
            0xFFFF_FFFF,
            true,
            &mut exec.frame_batch,
        );
        exec.poll_device_sync();

        // Atlas resize inside batch defers old atlas textures + old page_state_buf until end_frame_batch.
        exec.begin_frame_batch();
        let req_512 = SurfaceCachePrepareRequest {
            atlas_size: 512,
            ..req_1024.clone()
        };
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene_small,
            &req_512,
            0xFFFF_FFFF,
            true,
            &mut exec.frame_batch,
        );
        assert!(exec.frame_batch.deferred_destroy_textures.len() >= 11);
        assert!(exec.frame_batch.deferred_destroy_buffers.len() >= 2);
        let scope_commit = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
        exec.end_frame_batch();
        exec.poll_device_sync();
        assert!(pollster::block_on(scope_commit.pop()).is_none());
        assert!(exec.frame_batch.deferred_destroy_textures.is_empty());
        assert!(exec.frame_batch.deferred_destroy_buffers.is_empty());

        // Growth inside an aborted batch must drain cleanly and leave subsequent non-batch frames valid.
        exec.begin_frame_batch();
        let scene_large = build_test_scene_range(1..20, 0.0);
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene_large,
            &req_512,
            0xFFFF_FFFF,
            true,
            &mut exec.frame_batch,
        );
        assert!(!exec.frame_batch.deferred_destroy_buffers.is_empty());
        exec.abort_frame_batch();
        assert!(exec.frame_batch.deferred_destroy_buffers.is_empty());
        assert!(exec.frame_batch.command_buffers.is_empty());

        let scope_after_abort = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let scene_huge = build_test_scene_range(1..40, 0.0);
        exec.surface_cache.stage_from_scene(
            &exec.device,
            &exec.queue,
            &meshes,
            &scene_huge,
            &req_512,
            0xFFFF_FFFF,
            true,
            &mut exec.frame_batch,
        );
        exec.poll_device_sync();
        assert!(pollster::block_on(scope_after_abort.pop()).is_none());
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn page_state_fast_cut_seven_views_with_readbacks_zero_validation_errors() {
        let Ok(mut exec) = crate::executor::WgpuKernelExecutor::new_headless() else {
            return;
        };
        let meshes = SlotVec::new();
        // Spread 49 objects along X (0..980m) so 7 viewpoints experience continuous residency churn
        // and multiple `page_state_buf` power-of-two expansions (64 -> 128 -> 256).
        let mut scene = RetainedRenderScene::new();
        for i in 0..49u32 {
            let oid = i + 1;
            let x = (i as f32) * 20.0;
            scene.object_ids.push(oid);
            scene.mesh_ids.push(1);
            scene.submesh_start.push(0);
            scene.submesh_count.push(1);
            scene.material_ids.push(1);
            scene.layer_masks.push(1);
            scene.obj_flags.push(OBJ_FLAG_VISIBLE);
            scene.skin_slots.push(0);
            scene.queues.push(1000);
            scene.entity_orders.push(0);
            scene.local_aabb_min.push([-2.0, -2.0, -2.0]);
            scene.local_aabb_max.push([2.0, 2.0, 2.0]);
            scene.transforms.push([
                1.0, 0.0, 0.0, 0.0, //
                0.0, 1.0, 0.0, 0.0, //
                0.0, 0.0, 1.0, 0.0, //
                x, 0.0, 0.0, 1.0,
            ]);
            scene.world_aabb_min.push([x - 2.0, -2.0, -2.0]);
            scene.world_aabb_max.push([x + 2.0, 2.0, 2.0]);
            scene.draw_params.push([0.0; 8]);
        }

        let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let mut max_capacity_seen = 0u32;
        for view_idx in 0..7u32 {
            let cam_x = (view_idx as f32) * 140.0;
            let req = SurfaceCachePrepareRequest {
                atlas_size: 2048,
                default_card_shader_id: 1,
                camera_pos: [cam_x, 2.0, 4.0],
                cached_pre_exposure: 1.0,
                max_captures_per_frame: 64,
                custom_shader_by_queue: HashMap::new(),
            };
            for _frame in 0..5 {
                exec.surface_cache.stage_from_scene(
                    &exec.device,
                    &exec.queue,
                    &meshes,
                    &scene,
                    &req,
                    0xFFFF_FFFF,
                    true,
                    &mut exec.frame_batch,
                );
                max_capacity_seen = max_capacity_seen.max(exec.surface_cache.page_state_capacity);
            }
            // Readback at each viewpoint cut (7 views * 5 frames = 35 frames).
            let buf = exec
                .surface_cache
                .page_state_buffer()
                .expect("page_state_buf present");
            let _ = readback_u32_words(&exec.device, &exec.queue, buf, 16);
        }
        exec.poll_device_sync();
        let val_err = pollster::block_on(scope.pop());
        assert!(
            val_err.is_none(),
            "7-view fast-cut sequence must produce zero wgpu validation errors: {val_err:?}"
        );
        assert!(
            max_capacity_seen >= 128,
            "expected multi-view fast-cut sequence to exercise page_state_buf growth, max cap was {max_capacity_seen}"
        );
    }
}
