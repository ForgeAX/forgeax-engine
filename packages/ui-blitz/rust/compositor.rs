//! Browser-grade L2-B 512x512 Sparse Tile Picture Cache, exact per-node `DamageRect` tracking,
//! spatial-culled `UiDisplayList` replay, 4 flat Property Trees, budgeted Layerization, and
//! single-authority Z-order GPU Compositor planner for `UiDocument`.

#![cfg(feature = "gpu-wgpu")]

use std::sync::Arc;

#[path = "compositor_util.rs"]
mod compositor_util;
pub use compositor_util::DamageRectList;
use compositor_util::{rects_intersect, rounded_rect_as_flat_in_cull, DenseNodeMap, FastHashMap, FastHashSet};

use anyrender::{Filter, Glyph, NormalizedCoord, Paint, PaintRef, PaintScene, RenderContext};
use blitz_paint::{
    ElementCompositorInfo, ElementPaintAction, ScrollContentCompositorInfo, SubtreeCacheHook,
    SubtreeCacheKey,
};
use vello_common::filter_effects::Filter as VelloFilter;
use vello_common::geometry::RectU16;
use vello_common::kurbo::{Affine, BezPath, Point, Rect, Shape, Stroke, Vec2};
use vello_common::paint::{ImageSource, PaintType};
use vello_common::peniko::{BlendMode, Color, Fill, FontData, ImageBrush, StyleRef};
use vello_gpu::Scene;

use crate::gpu::{
    convert_filter, extract_axis_aligned_clip_rect, extract_axis_aligned_rounded_rect,
    extract_decoupled_backdrop_filter, fp_affine, fp_mix, fp_paint_ref, fp_rect,
    paint_ref_is_visible, transform_axis_aligned_rect, transform_bbox, DirectGpuBackdropBlurRect,
    DirectGpuImage, DirectGpuImageCache, RecordedGlyphStyle, RecordedShape, UiDisplayList,
    UiDisplayOp,
};

pub const UI_TILE_SIZE: u32 = 512;
const SCROLL_CONTENT_LAYER_TAG: u64 = 1u64 << 63;
const SCROLLBAR_DAMAGE_TAG: u64 = 1u64 << 62;
#[path = "compositor_shelf.rs"]
mod compositor_shelf;
use compositor_shelf::{shelf_limit, Shelf, MAX_ATLAS_DIM};

pub const DEFAULT_MAX_PROMOTED_LAYERS: usize = 16;
pub const DEFAULT_DESKTOP_LAYER_VRAM_BUDGET: usize = 32 * 1024 * 1024;
pub const DEFAULT_MOBILE_LAYER_VRAM_BUDGET: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy)]
pub struct UiCompositorConfig {
    pub enabled: bool,
    pub max_promoted_layers: usize,
    pub max_layer_vram_bytes: usize,
    pub max_single_layer_dim: u32,
}

impl Default for UiCompositorConfig {
    fn default() -> Self {
        let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
        Self {
            enabled: true,
            max_promoted_layers: DEFAULT_MAX_PROMOTED_LAYERS,
            max_layer_vram_bytes: if is_mobile {
                DEFAULT_MOBILE_LAYER_VRAM_BUDGET
            } else {
                DEFAULT_DESKTOP_LAYER_VRAM_BUDGET
            },
            max_single_layer_dim: MAX_ATLAS_DIM,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct UiCompositorDiagnostics {
    pub compositor_epoch: u64,
    pub compositor_only_frame: bool,
    pub full_invalidate: bool,
    pub damage_rects: Vec<[f32; 4]>,
    pub active_tile_count: usize,
    pub dirty_tile_count: usize,
    pub promoted_layer_count: usize,
    pub dirty_layer_count: usize,
    pub demoted_layer_count: usize,
    pub layer_vram_bytes: usize,
    pub tile_vram_bytes: usize,
    pub compositor_op_count: usize,
}

// ---------------------------------------------------------------------------
// 4 Flat Property Trees
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CompTransformNode {
    pub parent: u32,
    pub dom_node_id: u64,
    pub scroll_id: u32,
    pub local: [f32; 6],
    pub pre_translate: [f32; 2],
    pub post_translate: [f32; 2],
    pub world: [f32; 6],
}

impl CompTransformNode {
    pub const IDENTITY: [f32; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

    pub fn root() -> Self {
        Self {
            parent: 0,
            dom_node_id: 0,
            scroll_id: 0,
            local: Self::IDENTITY,
            pre_translate: [0.0, 0.0],
            post_translate: [0.0, 0.0],
            world: Self::IDENTITY,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CompClipNode {
    pub parent: u32,
    pub transform_id: u32,
    pub local_rect: [f32; 4],
    pub radii: [f32; 4],
    pub screen_clip: [f32; 4],
    pub rounded_box: [f32; 4],
    pub rounded_radii: [f32; 4],
}

impl CompClipNode {
    pub fn root(w: u32, h: u32) -> Self {
        let r = [0.0, 0.0, w as f32, h as f32];
        Self {
            parent: 0,
            transform_id: 0,
            local_rect: r,
            radii: [0.0; 4],
            screen_clip: r,
            rounded_box: r,
            rounded_radii: [0.0; 4],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CompEffectNode {
    pub parent: u32,
    pub dom_node_id: u64,
    pub opacity: f32,
    pub world_opacity: f32,
    pub blend_mode: u8,
    pub has_backdrop_blur: bool,
    pub backdrop_sigma: f32,
}

impl CompEffectNode {
    pub fn root() -> Self {
        Self {
            parent: 0,
            dom_node_id: 0,
            opacity: 1.0,
            world_opacity: 1.0,
            blend_mode: 0,
            has_backdrop_blur: false,
            backdrop_sigma: 0.0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CompScrollNode {
    pub parent: u32,
    pub dom_node_id: u64,
    pub scroll_offset: [f32; 2],
    pub scroll_bounds: [f32; 4],
}

impl CompScrollNode {
    pub fn root() -> Self {
        Self {
            parent: 0,
            dom_node_id: 0,
            scroll_offset: [0.0, 0.0],
            scroll_bounds: [0.0; 4],
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CompPropertyTrees {
    pub transforms: Vec<CompTransformNode>,
    pub clips: Vec<CompClipNode>,
    pub effects: Vec<CompEffectNode>,
    pub scrolls: Vec<CompScrollNode>,
}

impl CompPropertyTrees {
    pub fn new(w: u32, h: u32) -> Self {
        Self {
            transforms: vec![CompTransformNode::root()],
            clips: vec![CompClipNode::root(w, h)],
            effects: vec![CompEffectNode::root()],
            scrolls: vec![CompScrollNode::root()],
        }
    }

    pub fn push_transform(&mut self, node: CompTransformNode) -> u32 {
        let id = self.transforms.len() as u32;
        self.transforms.push(node);
        id
    }

    pub fn push_clip(&mut self, node: CompClipNode) -> u32 {
        let id = self.clips.len() as u32;
        self.clips.push(node);
        id
    }

    pub fn push_effect(&mut self, node: CompEffectNode) -> u32 {
        let id = self.effects.len() as u32;
        self.effects.push(node);
        id
    }

    pub fn push_scroll(&mut self, node: CompScrollNode) -> u32 {
        let id = self.scrolls.len() as u32;
        self.scrolls.push(node);
        id
    }
}

// ---------------------------------------------------------------------------
// Wire Plan & Batch Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CompTileKey {
    pub slice_id: u32,
    pub tx: u16,
    pub ty: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompActiveTile {
    pub key: CompTileKey,
    pub width: u16,
    pub height: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompActiveVectorLayer {
    pub layer_id: u64,
    pub width: u16,
    pub height: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompRasterTarget {
    Tile {
        key: CompTileKey,
        width: u16,
        height: u16,
        partial_rect: Option<[u16; 4]>,
        /// Conservative ink in the current raster target (scene or atlas).
        ink: Option<[u16; 4]>,
    },
    VectorLayer {
        layer_id: u64,
        width: u16,
        height: u16,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompRasterAtlasCopy {
    pub target: CompRasterTarget,
    pub atlas_src_x: u32,
    pub atlas_src_y: u32,
    pub dst_x: u32,
    pub dst_y: u32,
    pub copy_w: u32,
    pub copy_h: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompRasterBatchPlan {
    None,
    DirectSingle { target: CompRasterTarget },
    BatchAtlas {
        batch_width: u16,
        batch_height: u16,
        copies: Vec<CompRasterAtlasCopy>,
    },
}

#[derive(Debug, Clone)]
pub enum CompOp {
    DrawTileSlice {
        slice_id: u32,
        transform_id: u32,
        clip_id: u32,
        effect_id: u32,
    },
    DrawPromotedCanvas {
        tagged_tex_id: u32,
        local_rect: [f32; 4],
        radii: [f32; 4],
        transform_id: u32,
        clip_id: u32,
        effect_id: u32,
        straight_alpha: bool,
    },
    BackdropBlur {
        rects: Vec<DirectGpuBackdropBlurRect>,
        clip_id: u32,
        effect_id: u32,
    },
    DrawVectorLayer {
        layer_id: u64,
        local_rect: [f32; 4],
        radii: [f32; 4],
        transform_id: u32,
        clip_id: u32,
        effect_id: u32,
    },
}

#[derive(Debug, Clone)]
pub struct CompPlan {
    pub ui_width: u32,
    pub ui_height: u32,
    pub scale_bits: u64,
    pub compositor_epoch: u64,
    pub full_invalidate: bool,
    pub trees: CompPropertyTrees,
    pub ops: Vec<CompOp>,
    pub active_tiles: Vec<CompActiveTile>,
    pub active_vector_layers: Vec<CompActiveVectorLayer>,
}

/// Self-contained `Send` raster payload replayed into `vello_gpu::Scene` on `UiRasterWorker`.
pub struct CompRecordedRasterBatch {
    pub plan: CompPlan,
    pub raster_plan: CompRasterBatchPlan,
    pub scene_width: u16,
    pub scene_height: u16,
    pub slices: Arc<Vec<RecordedStream>>,
    pub vector_layers: Arc<FastHashMap<u64, Arc<RecordedStream>>>,
    pub patches: Vec<ScheduledReplayPatch>,
    pub bitmaps: Vec<DirectGpuImage>,
    pub inline_canvas_textures: Vec<u32>,
}

#[derive(Debug, Clone, Copy)]
pub enum ReplaySourceKind {
    Slice(u32),
    VectorLayer(u64),
}

#[derive(Debug, Clone, Copy)]
pub struct ScheduledReplayPatch {
    pub source: ReplaySourceKind,
    /// Clip box in the batch `Scene` `[x0, y0, x1, y1]`.
    pub atlas_clip: Rect,
    /// Source-space culling rectangle `[sx0, sy0, sx1, sy1]`.
    pub source_cull: Rect,
    /// Translation `(dx, dy)` applied to source ops to place them at `atlas_clip`.
    pub offset: (f64, f64),
}

impl CompRecordedRasterBatch {
    /// Replays ONLY the dirty patches into `scene` + `resources` with spatial culling!
    pub fn replay_into(&mut self, scene: &mut Scene, resources: &mut vello_gpu::Resources) {
        scene.reset_and_resize(self.scene_width.max(1), self.scene_height.max(1));
        let mut path_scratch = BezPath::new();
        for (index, patch) in self.patches.iter().enumerate() {
            let stream_opt = match patch.source {
                ReplaySourceKind::Slice(sid) => self.slices.get(sid as usize),
                ReplaySourceKind::VectorLayer(lid) => self.vector_layers.get(&lid).map(|a| a.as_ref()),
            };
            let Some(stream) = stream_opt else {
                continue;
            };
            let target = match &mut self.raster_plan {
                CompRasterBatchPlan::DirectSingle { target } => target,
                CompRasterBatchPlan::BatchAtlas { copies, .. } => &mut copies[index].target,
                CompRasterBatchPlan::None => continue,
            };
            let mut replay = |scene: &mut Scene| {
                scene.set_transform(Affine::IDENTITY);
                scene.set_fill_rule(Fill::NonZero);
                scene.push_clip_rect(&patch.atlas_clip);
                stream.replay_spatially_culled(
                    patch.source_cull,
                    patch.offset,
                    scene,
                    resources,
                    &mut path_scratch,
                );
                scene.pop_clip();
            };
            if let CompRasterTarget::Tile { ink, .. } = target {
                *ink = scene.record_patch_bounds(replay).map(|b| [b.x0, b.y0, b.x1, b.y1]);
            } else {
                replay(scene);
            }
        }
    }
}

/// Output of `UiDocument::record_compositor_frame`.
pub enum CompositorFrameOutput {
    /// Clean frame with zero DOM, style, or compositor changes.
    Clean,
    /// Pure `transform` / `opacity` / `scroll` update on promoted layers: 0 Vello rasterization!
    CompositorOnly(CompPlan),
    /// 1 or more dirty 512x512 sparse tiles or dirty promoted vector layers to rasterize.
    RasterBatches(Vec<CompRecordedRasterBatch>),
    /// Exotic fallback (e.g. rotated `backdrop-filter` or `Oracle Mode` disabled): single fullscreen `UiDisplayList`.
    FallbackFullScene(UiDisplayList),
}

// ---------------------------------------------------------------------------
// Exact `DamageRect` Coalescer & Per-Node `last_paint_bbox` Tracker
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NodeOwner {
    InlineSlice(u32),
    PromotedLayer(u64),
}

#[derive(Debug, Clone, Copy)]
struct NodePaintHistory {
    self_visual_key: u64,
    local_content_key: u64,
    screen_bbox: Rect,
    owner: NodeOwner,
    transform_bits: [u64; 6],
    opacity_bits: u32,
    churn_streak: u32,
    update_freq: f32,
    last_seen_frame: u64,
}

#[derive(Debug, Clone)]
struct ResidentVectorLayer {
    local_origin: Vec2,
    width: u16,
    height: u16,
    vram_bytes: usize,
    content_key: u64,
    recorded: Option<Arc<RecordedStream>>,
    last_used_frame: u64,
}

#[derive(Clone)]
struct CachedCompSubtree {
    key: SubtreeCacheKey,
    could_promote: bool,
    backdrop: bool,
    inline_opacity_bits: u32,
    inline_rounded_clip: Option<([u64; 4], [u32; 4])>,
    leading_backdrop_blur: Option<DirectGpuBackdropBlurRect>,
    chunk: Arc<RecordedStream>,
    max_filter_pad: u16,
    all_seen_nodes: Arc<[SeenNodeFrameInfo]>,
    seen_node_ids: Arc<[u64]>,
    last_replayed_frame: u64,
    last_replayed_owner: Option<NodeOwner>,
    images: Arc<[(u32, u64, u32, u32)]>,
    inline_canvas_textures: Arc<[u32]>,
}

#[derive(Clone, Copy)]
struct CompSubtreeCheckpoint {
    slice_count: usize,
    was_opened_with_scopes: bool,
    inline_scopes_len: usize,
    admitted_layers_len: usize,
    demoted_before: usize,
    cur_slice_ops_len: usize,
    cur_slice_glyphs_len: usize,
    cur_slice_coords_len: usize,
    cur_slice_open_pushes_len: usize,
    seen_nodes_len: usize,
    bitmaps_len: usize,
    canvases_len: usize,
    emitted_blurs_len: usize,
    scrollbar_events_len: usize,
    promoted_canvases_len: usize,
    had_vello_backdrop: bool,
    inline_opacity_bits: u32,
    inline_rounded_clip: Option<([u64; 4], [u32; 4])>,
}

#[derive(Clone)]
struct EmittedBlurRecord {
    rect: DirectGpuBackdropBlurRect,
    slices_before: usize,
    ops_before: usize,
    slices_after: usize,
}

#[derive(Default)]
pub struct UiCompositorState {
    pub config: UiCompositorConfig,
    pub last_frame_used_compositor: bool,
    pub diagnostics: UiCompositorDiagnostics,
    frame_index: u64,
    compositor_epoch: u64,
    last_viewport: Option<(u32, u32, u64, bool)>,
    node_history: DenseNodeMap<NodePaintHistory>,
    resident_layers: DenseNodeMap<ResidentVectorLayer>,
    tile_fingerprints: FastHashMap<CompTileKey, u64>,
    slice_tile_cache: Vec<(u64, Rect, Vec<(CompActiveTile, u64)>)>,
    last_ops_signature: u64,
    last_trees: Option<CompPropertyTrees>,
    inline_subtree_cache: DenseNodeMap<CachedCompSubtree>,
    inline_subtree_churn: DenseNodeMap<(u64, u8)>,
    node_base_visual_keys: DenseNodeMap<(u64, u64, u64)>,
    node_style_visual_hashes: DenseNodeMap<([usize; 7], u64)>,
    node_subtree_content_meta: DenseNodeMap<(u64, u64, bool)>,
}

impl UiCompositorState {
    pub fn new() -> Self {
        Self {
            config: UiCompositorConfig::default(),
            last_frame_used_compositor: true,
            ..Self::default()
        }
    }

    pub fn clear_subtree_caches(&mut self) {
        self.inline_subtree_cache.clear();
        self.inline_subtree_churn.clear();
        self.node_base_visual_keys.clear();
        self.node_style_visual_hashes.clear();
        self.node_subtree_content_meta.clear();
    }

    pub fn reset(&mut self) {
        self.last_viewport = None;
        self.node_history.clear();
        self.resident_layers.clear();
        self.tile_fingerprints.clear();
        self.slice_tile_cache.clear();
        self.last_ops_signature = 0;
        self.last_trees = None;
        self.clear_subtree_caches();
    }
}

// ---------------------------------------------------------------------------
// Bounded Op Stream & O(1) Spatial-Culled Replay
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum BoundedOpKind {
    Op(UiDisplayOp),
    Subtree {
        stream: Arc<RecordedStream>,
        offset: (f64, f64),
    },
}

#[derive(Debug, Clone)]
pub struct BoundedOp {
    pub kind: BoundedOpKind,
    pub bbox: Rect,
    pub pop_idx: u32,
    pub op_fp: u64,
    pub filter_pad: u16,
}

#[derive(Debug, Clone, Default)]
pub struct RecordedStream {
    pub ops: Vec<BoundedOp>,
    pub glyphs: Vec<glifo::Glyph>,
    pub norm_coords: Vec<NormalizedCoord>,
    pub total_bounds: Option<Rect>,
    pub stream_fp: u64,
}

#[inline]
fn anyrender_filter_expansion_px(f: &Filter) -> u16 {
    let exp = f.expansion_rect();
    let m = exp
        .x0
        .abs()
        .max(exp.y0.abs())
        .max(exp.x1.abs())
        .max(exp.y1.abs());
    if m > 0.0 && m.is_finite() {
        ((m.ceil() as u16).saturating_add(2)).min(128)
    } else {
        0
    }
}

#[inline]
fn rects_overlap_gt_half(a: Rect, b: Rect) -> bool {
    let inter = a.intersect(b);
    inter.width() > 0.5 && inter.height() > 0.5
}

impl RecordedStream {
    pub fn is_empty_of_draws(&self) -> bool {
        self.total_bounds.is_none()
    }

    pub fn intersects_draw_bounds(&self, region: Rect) -> bool {
        self.intersects_draw_bounds_within(self.total_bounds, region)
    }

    fn intersects_draw_bounds_within(&self, bounds: Option<Rect>, region: Rect) -> bool {
        let Some(tb) = bounds else {
            return false;
        };
        if !rects_overlap_gt_half(tb, region) {
            return false;
        }
        self.ops.iter().any(|bop| match &bop.kind {
            BoundedOpKind::Op(
                UiDisplayOp::PushLayer { .. }
                | UiDisplayOp::PushClip { .. }
                | UiDisplayOp::PopLayer
                | UiDisplayOp::PopClip,
            ) => false,
            BoundedOpKind::Op(_) => rects_overlap_gt_half(bop.bbox, region),
            BoundedOpKind::Subtree { stream, offset } => {
                rects_overlap_gt_half(bop.bbox, region)
                    && stream.intersects_draw_bounds(region - Vec2::new(offset.0, offset.1))
            }
        })
    }

    pub fn accumulate_tile_info(
        &self,
        tile_rect: Rect,
        offset: (f64, f64),
        tile_fp: &mut u64,
        max_filter_pad: &mut u16,
        has_draw: &mut bool,
    ) {
        let off_vec = Vec2::new(offset.0, offset.1);
        let local_tile = tile_rect - off_vec;
        let Some(tb) = self.total_bounds else {
            return;
        };
        if !rects_intersect(tb, local_tile) {
            return;
        }
        let mut idx = 0usize;
        while idx < self.ops.len() {
            let bop = &self.ops[idx];
            match &bop.kind {
                BoundedOpKind::Op(UiDisplayOp::PushLayer { .. } | UiDisplayOp::PushClip { .. }) => {
                    if !rects_intersect(bop.bbox, local_tile) && bop.pop_idx > idx as u32 {
                        idx = (bop.pop_idx as usize) + 1;
                        continue;
                    }
                    *max_filter_pad = (*max_filter_pad).max(bop.filter_pad);
                    fp_mix(tile_fp, bop.op_fp);
                    fp_rect(tile_fp, bop.bbox + off_vec);
                }
                BoundedOpKind::Op(UiDisplayOp::PopLayer | UiDisplayOp::PopClip) => {
                    fp_mix(tile_fp, bop.op_fp);
                }
                BoundedOpKind::Op(_) => {
                    if rects_intersect(bop.bbox, local_tile) {
                        *has_draw = true;
                        *max_filter_pad = (*max_filter_pad).max(bop.filter_pad);
                        fp_mix(tile_fp, bop.op_fp);
                        fp_rect(tile_fp, bop.bbox + off_vec);
                    }
                }
                BoundedOpKind::Subtree {
                    stream,
                    offset: child_off,
                } => {
                    if rects_intersect(bop.bbox, local_tile) {
                        if bop.bbox.x0 >= local_tile.x0
                            && bop.bbox.y0 >= local_tile.y0
                            && bop.bbox.x1 <= local_tile.x1
                            && bop.bbox.y1 <= local_tile.y1
                        {
                            *has_draw = true;
                            *max_filter_pad = (*max_filter_pad).max(bop.filter_pad);
                            fp_mix(tile_fp, bop.op_fp);
                            fp_rect(tile_fp, bop.bbox + off_vec);
                        } else {
                            stream.accumulate_tile_info(
                                tile_rect,
                                (offset.0 + child_off.0, offset.1 + child_off.1),
                                tile_fp,
                                max_filter_pad,
                                has_draw,
                            );
                        }
                    }
                }
            }
            idx += 1;
        }
    }

    pub fn replay_spatially_culled(
        &self,
        cull_rect: Rect,
        offset: (f64, f64),
        scene: &mut Scene,
        resources: &mut vello_gpu::Resources,
        path_scratch: &mut BezPath,
    ) {
        if let Some(tb) = self.total_bounds {
            if !rects_intersect(tb, cull_rect) {
                return;
            }
        } else {
            return;
        }
        let has_offset = offset.0 != 0.0 || offset.1 != 0.0;
        let offset_xf = Affine::translate(offset);
        let mut idx = 0usize;
        while idx < self.ops.len() {
            let bop = &self.ops[idx];
            match &bop.kind {
                BoundedOpKind::Op(UiDisplayOp::PushLayer {
                    fill,
                    blend,
                    alpha,
                    transform,
                    clip,
                    filter,
                    backdrop,
                }) => {
                    if !rects_intersect(bop.bbox, cull_rect) && bop.pop_idx > idx as u32 {
                        idx = (bop.pop_idx as usize) + 1;
                        continue;
                    }
                    let xf = if has_offset {
                        offset_xf * *transform
                    } else {
                        *transform
                    };
                    scene.set_transform(xf);
                    scene.set_fill_rule(*fill);
                    if let Some(backdrop) = backdrop {
                        clip.write_to_scratch(path_scratch);
                        scene.push_clip_path(path_scratch);
                        scene.push_backdrop_layer(
                            path_scratch,
                            *blend,
                            *alpha,
                            filter.clone(),
                            backdrop.clone(),
                        );
                    } else {
                        match clip {
                            RecordedShape::Rect(r) => scene.push_clip_rect(r),
                            RecordedShape::RoundedRect(rr) => {
                                if filter.is_none()
                                    && let Some(flat_r) =
                                        rounded_rect_as_flat_in_cull(rr, *transform, cull_rect)
                                {
                                    scene.push_clip_rect(&flat_r);
                                } else {
                                    path_scratch.truncate(0);
                                    path_scratch.extend(rr.path_elements(0.1));
                                    scene.push_clip_path(path_scratch);
                                }
                            }
                            RecordedShape::Path(p) => scene.push_clip_path(p),
                        }
                        scene.push_layer(None, Some(*blend), Some(*alpha), None, filter.clone());
                    }
                }
                BoundedOpKind::Op(UiDisplayOp::PushClip {
                    fill,
                    transform,
                    clip,
                }) => {
                    if !rects_intersect(bop.bbox, cull_rect) && bop.pop_idx > idx as u32 {
                        idx = (bop.pop_idx as usize) + 1;
                        continue;
                    }
                    let xf = if has_offset {
                        offset_xf * *transform
                    } else {
                        *transform
                    };
                    scene.set_transform(xf);
                    scene.set_fill_rule(*fill);
                    match clip {
                        RecordedShape::Rect(r) => scene.push_clip_rect(r),
                        RecordedShape::RoundedRect(rr) => {
                            if let Some(flat_r) =
                                rounded_rect_as_flat_in_cull(rr, *transform, cull_rect)
                            {
                                scene.push_clip_rect(&flat_r);
                            } else {
                                path_scratch.truncate(0);
                                path_scratch.extend(rr.path_elements(0.1));
                                scene.push_clip_path(path_scratch);
                            }
                        }
                        RecordedShape::Path(p) => scene.push_clip_path(p),
                    }
                }
                BoundedOpKind::Op(UiDisplayOp::PopLayer) => {
                    scene.pop_layer();
                    scene.pop_clip();
                }
                BoundedOpKind::Op(UiDisplayOp::PopClip) => {
                    scene.pop_clip();
                }
                BoundedOpKind::Op(UiDisplayOp::Fill {
                    fill,
                    transform,
                    paint,
                    brush_transform,
                    shape: RecordedShape::RoundedRect(rr),
                }) => {
                    if rects_intersect(bop.bbox, cull_rect) {
                        let xf = if has_offset {
                            offset_xf * *transform
                        } else {
                            *transform
                        };
                        scene.set_transform(xf);
                        scene.set_fill_rule(*fill);
                        scene.set_paint(paint.clone());
                        scene.set_paint_transform(brush_transform.unwrap_or(Affine::IDENTITY));
                        if let Some(flat_r) =
                            rounded_rect_as_flat_in_cull(rr, *transform, cull_rect)
                        {
                            scene.fill_rect(&flat_r);
                        } else {
                            path_scratch.truncate(0);
                            path_scratch.extend(rr.path_elements(0.1));
                            scene.fill_path(path_scratch);
                        }
                    }
                }
                BoundedOpKind::Op(other) => {
                    if rects_intersect(bop.bbox, cull_rect) {
                        UiDisplayList::replay_ops(
                            std::slice::from_ref(other),
                            &self.glyphs,
                            &self.norm_coords,
                            scene,
                            resources,
                            path_scratch,
                            offset,
                        );
                    }
                }
                BoundedOpKind::Subtree {
                    stream,
                    offset: child_off,
                } => {
                    if rects_intersect(bop.bbox, cull_rect) {
                        stream.replay_spatially_culled(
                            cull_rect - Vec2::new(child_off.0, child_off.1),
                            (offset.0 + child_off.0, offset.1 + child_off.1),
                            scene,
                            resources,
                            path_scratch,
                        );
                    }
                }
            }
            idx += 1;
        }
    }
}

// ---------------------------------------------------------------------------
// Active Scope Stack & Layered Display Recorder
// ---------------------------------------------------------------------------

#[derive(Clone)]
enum OpenScopeKind {
    Clip {
        fill: Fill,
        transform: Affine,
        clip: RecordedShape,
    },
    Layer {
        fill: Fill,
        blend: BlendMode,
        alpha: f32,
        transform: Affine,
        clip: RecordedShape,
        filter: Option<VelloFilter>,
        backdrop: Option<VelloFilter>,
    },
}

#[derive(Clone)]
struct ActiveScope {
    kind: OpenScopeKind,
    clip_rect: Option<Rect>,
    rounded: Option<(Rect, [f32; 4])>,
    opacity_mul: f32,
    filter_pad: u16,
    non_splittable: bool,
}

struct StreamBuilder {
    stream: RecordedStream,
    open_push_indices: Vec<(usize, Option<Rect>, u16)>,
}

impl StreamBuilder {
    fn new() -> Self {
        Self {
            stream: RecordedStream {
                ops: Vec::new(),
                glyphs: Vec::new(),
                norm_coords: Vec::new(),
                total_bounds: None,
                stream_fp: 0xCBF29CE484222325u64,
            },
            open_push_indices: Vec::new(),
        }
    }

    fn push_scope(&mut self, scope: &ActiveScope) {
        let idx = self.stream.ops.len();
        let op = match &scope.kind {
            OpenScopeKind::Clip {
                fill,
                transform,
                clip,
            } => UiDisplayOp::PushClip {
                fill: *fill,
                transform: *transform,
                clip: clip.clone(),
            },
            OpenScopeKind::Layer {
                fill,
                blend,
                alpha,
                transform,
                clip,
                filter,
                backdrop,
            } => UiDisplayOp::PushLayer {
                fill: *fill,
                blend: *blend,
                alpha: *alpha,
                transform: *transform,
                clip: clip.clone(),
                filter: filter.clone(),
                backdrop: backdrop.clone(),
            },
        };
        let mut fp = 0x9E3779B97F4A7C15u64;
        fp_mix(&mut fp, idx as u64);
        self.stream.ops.push(BoundedOp {
            kind: BoundedOpKind::Op(op),
            bbox: Rect::ZERO,
            pop_idx: idx as u32,
            op_fp: fp,
            filter_pad: scope.filter_pad,
        });
        self.open_push_indices.push((idx, None, scope.filter_pad));
    }

    fn pop_scope(&mut self, is_layer: bool) {
        let pop_idx = self.stream.ops.len();
        let pop_op = if is_layer {
            UiDisplayOp::PopLayer
        } else {
            UiDisplayOp::PopClip
        };
        self.stream.ops.push(BoundedOp {
            kind: BoundedOpKind::Op(pop_op),
            bbox: Rect::ZERO,
            pop_idx: pop_idx as u32,
            op_fp: 0x03,
            filter_pad: 0,
        });
        if let Some((push_idx, accum_bbox, pad)) = self.open_push_indices.pop() {
            let expanded = accum_bbox.map(|b| {
                if pad > 0 {
                    let p = f64::from(pad);
                    b.inflate(p, p)
                } else {
                    b
                }
            });
            let eb_or_zero = expanded.unwrap_or(Rect::ZERO);
            self.stream.ops[push_idx].pop_idx = pop_idx as u32;
            self.stream.ops[push_idx].bbox = eb_or_zero;
            fp_mix(&mut self.stream.stream_fp, self.stream.ops[push_idx].op_fp);
            fp_rect(&mut self.stream.stream_fp, eb_or_zero);
            if let Some(eb) = expanded {
                if let Some((_, parent_bbox, _)) = self.open_push_indices.last_mut() {
                    *parent_bbox = Some(match *parent_bbox {
                        Some(pb) => pb.union(eb),
                        None => eb,
                    });
                } else {
                    self.stream.total_bounds = Some(match self.stream.total_bounds {
                        Some(tb) => tb.union(eb),
                        None => eb,
                    });
                }
            }
        }
    }

    fn push_draw(&mut self, op: UiDisplayOp, bbox: Rect, op_fp: u64, filter_pad: u16) {
        if bbox.width() <= 0.0 || bbox.height() <= 0.0 {
            return;
        }
        fp_mix(&mut self.stream.stream_fp, op_fp);
        fp_rect(&mut self.stream.stream_fp, bbox);
        self.stream.ops.push(BoundedOp {
            kind: BoundedOpKind::Op(op),
            bbox,
            pop_idx: 0,
            op_fp,
            filter_pad,
        });
        if let Some((_, parent_bbox, _)) = self.open_push_indices.last_mut() {
            *parent_bbox = Some(match *parent_bbox {
                Some(pb) => pb.union(bbox),
                None => bbox,
            });
        } else {
            self.stream.total_bounds = Some(match self.stream.total_bounds {
                Some(tb) => tb.union(bbox),
                None => bbox,
            });
        }
    }

    fn has_any_draws(&self) -> bool {
        self.stream.total_bounds.is_some()
            || self.open_push_indices.iter().any(|(_, b, _)| b.is_some())
    }

    fn intersects_draw_bounds(&self, region: Rect) -> bool {
        let mut any_bounds = self.stream.total_bounds;
        for &(_, b, pad) in &self.open_push_indices {
            if let Some(mut bb) = b {
                if pad > 0 {
                    let p = f64::from(pad);
                    bb = bb.inflate(p, p);
                }
                any_bounds = Some(any_bounds.map_or(bb, |tb| tb.union(bb)));
            }
        }
        self.stream.intersects_draw_bounds_within(any_bounds, region)
    }

    fn seal_closing_open_scopes(mut self, active_scopes: &[ActiveScope]) -> RecordedStream {
        for scope in active_scopes.iter().rev() {
            let is_layer = matches!(scope.kind, OpenScopeKind::Layer { .. });
            self.pop_scope(is_layer);
        }
        self.stream
    }
}

struct RecordingLayerTarget {
    layer_id: u64,
    builder: StreamBuilder,
    scopes: Vec<ActiveScope>,
    bounds_rect: Rect,
}

#[derive(Debug, Clone)]
struct SeenNodeFrameInfo {
    node_id: u64,
    self_visual_key: u64,
    local_content_key: u64,
    screen_bbox: Rect,
    owner: NodeOwner,
    transform_bits: [u64; 6],
    opacity_bits: u32,
}

pub struct LayeredCompositorRecorder<'a> {
    state: &'a mut UiCompositorState,
    image_cache: &'a mut DirectGpuImageCache,
    width: u32,
    height: u32,
    scale_bits: u64,
    backdrop: bool,
    enable_subtree_cache: bool,
    full_invalidate: bool,
    viewport_rect: Rect,
    trees: CompPropertyTrees,
    comp_ops: Vec<CompOp>,
    slices: Vec<RecordedStream>,
    cur_slice: StreamBuilder,
    cur_slice_opened_with_scopes: bool,
    inline_scopes: Vec<ActiveScope>,
    recording_layer: Option<RecordingLayerTarget>,
    recorded_layers: FastHashMap<u64, Arc<RecordedStream>>,
    admitted_layers: Vec<(u64, u16, u16, usize, bool)>, // (layer_id, w, h, vram, is_dirty)
    admitted_vram_bytes: usize,
    priority_ranked_pool: Option<(FastHashSet<u64>, usize)>,
    demoted_count: usize,
    seen_nodes: Vec<SeenNodeFrameInfo>,
    bitmaps: Vec<DirectGpuImage>,
    emitted_image_ids: FastHashSet<u32>,
    inline_canvas_textures: Vec<u32>,
    has_vello_backdrop_filter: bool,
    sub_doc_depth: u32,
    subtree_checkpoints: Vec<CompSubtreeCheckpoint>,
    emitted_blurs_log: Vec<EmittedBlurRecord>,
    scrollbar_events_count: usize,
    promoted_canvases_count: usize,
}

impl<'a> LayeredCompositorRecorder<'a> {
    pub fn new(
        state: &'a mut UiCompositorState,
        image_cache: &'a mut DirectGpuImageCache,
        width: u32,
        height: u32,
        scale: f64,
        backdrop: bool,
        enable_subtree_cache: bool,
    ) -> Self {
        let scale_bits = scale.to_bits();
        let vp_key = (width, height, scale_bits, backdrop);
        let full_invalidate = state.last_viewport != Some(vp_key);
        if full_invalidate {
            state.tile_fingerprints.clear();
            state.slice_tile_cache.clear();
            state.resident_layers.clear();
            state.node_history.clear();
            state.clear_subtree_caches();
            state.last_viewport = Some(vp_key);
        } else if !enable_subtree_cache {
            state.clear_subtree_caches();
        }
        let priority_ranked_pool = Self::precompute_priority_pool(state);
        Self {
            state,
            image_cache,
            width,
            height,
            scale_bits,
            backdrop,
            enable_subtree_cache,
            full_invalidate,
            viewport_rect: Rect::new(0.0, 0.0, f64::from(width), f64::from(height)),
            trees: CompPropertyTrees::new(width, height),
            comp_ops: Vec::new(),
            slices: Vec::new(),
            cur_slice: StreamBuilder::new(),
            cur_slice_opened_with_scopes: true,
            inline_scopes: Vec::new(),
            recording_layer: None,
            recorded_layers: FastHashMap::default(),
            admitted_layers: Vec::new(),
            admitted_vram_bytes: 0,
            priority_ranked_pool,
            demoted_count: 0,
            seen_nodes: Vec::with_capacity(64),
            bitmaps: Vec::new(),
            emitted_image_ids: FastHashSet::default(),
            inline_canvas_textures: Vec::new(),
            has_vello_backdrop_filter: false,
            sub_doc_depth: 0,
            subtree_checkpoints: Vec::with_capacity(16),
            emitted_blurs_log: Vec::with_capacity(16),
            scrollbar_events_count: 0,
            promoted_canvases_count: 0,
        }
    }

    #[inline]
    fn current_inline_rounded_clip_bits(&self) -> Option<([u64; 4], [u32; 4])> {
        self.current_inline_rounded_clip().map(|(r, rad)| {
            (
                [r.x0.to_bits(), r.y0.to_bits(), r.x1.to_bits(), r.y1.to_bits()],
                [
                    rad[0].to_bits(),
                    rad[1].to_bits(),
                    rad[2].to_bits(),
                    rad[3].to_bits(),
                ],
            )
        })
    }

    fn precompute_priority_pool(state: &UiCompositorState) -> Option<(FastHashSet<u64>, usize)> {
        if state.node_history.is_empty() || state.config.max_promoted_layers == 0 {
            return None;
        }
        let prev_frame = state.frame_index;
        let mut candidates: Vec<(u64, f32, usize)> = Vec::new();
        for (nid, hist) in state.node_history.iter() {
            if hist.last_seen_frame != prev_frame {
                continue;
            }
            let is_resident = state.resident_layers.contains_key(&nid);
            if !is_resident && hist.churn_streak == 0 && !matches!(hist.owner, NodeOwner::PromotedLayer(_)) {
                continue;
            }
            let area = hist.screen_bbox.area().max(1.0) as f32;
            let est_vram = state
                .resident_layers
                .get(&nid)
                .map(|r| r.vram_bytes)
                .unwrap_or_else(|| ((area as usize).saturating_mul(4)).max(64));
            if est_vram > state.config.max_layer_vram_bytes {
                continue;
            }
            let hysteresis = if is_resident { 1.15_f32 } else { 1.0_f32 };
            let score = (hist.update_freq + 1.0) * area * hysteresis;
            candidates.push((nid, score, est_vram));
        }
        if candidates.len() <= state.config.max_promoted_layers {
            let total_vram: usize = candidates.iter().map(|c| c.2).sum();
            if total_vram <= state.config.max_layer_vram_bytes {
                return None;
            }
        }
        candidates.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
        let mut chosen = FastHashSet::default();
        chosen.reserve(state.config.max_promoted_layers);
        let mut used_vram = 0usize;
        for (nid, _score, vram) in candidates {
            if chosen.len() >= state.config.max_promoted_layers {
                break;
            }
            if used_vram.saturating_add(vram) <= state.config.max_layer_vram_bytes {
                chosen.insert(nid);
                used_vram += vram;
            }
        }
        Some((chosen, used_vram))
    }

    fn inline_has_non_splittable_scope(&self) -> bool {
        self.inline_scopes.iter().any(|s| s.non_splittable)
    }

    fn current_inline_ancestor_clip(&self) -> Rect {
        for s in self.inline_scopes.iter().rev() {
            if let Some(r) = s.clip_rect {
                return r;
            }
        }
        self.viewport_rect
    }

    fn current_inline_rounded_clip(&self) -> Option<(Rect, [f32; 4])> {
        for s in self.inline_scopes.iter().rev() {
            if let Some(rr) = s.rounded {
                return Some(rr);
            }
        }
        None
    }

    fn current_inline_opacity(&self) -> f32 {
        let mut op = 1.0_f32;
        for s in &self.inline_scopes {
            op *= s.opacity_mul;
        }
        op.clamp(0.0, 1.0)
    }

    fn current_active_bounds_and_pad(&self) -> (Rect, u16) {
        if let Some(ref rl) = self.recording_layer {
            let clip = rl
                .scopes
                .iter()
                .rev()
                .find_map(|s| s.clip_rect)
                .unwrap_or(rl.bounds_rect);
            let pad = rl.scopes.iter().map(|s| s.filter_pad).max().unwrap_or(0);
            (clip, pad)
        } else {
            let clip = self.current_inline_ancestor_clip();
            let pad = self
                .inline_scopes
                .iter()
                .map(|s| s.filter_pad)
                .max()
                .unwrap_or(0);
            (clip, pad)
        }
    }

    fn ensure_cur_slice_scopes_open(&mut self) {
        if !self.cur_slice_opened_with_scopes {
            for scope in &self.inline_scopes {
                self.cur_slice.push_scope(scope);
            }
            self.cur_slice_opened_with_scopes = true;
        }
    }

    /// Seals the current inline `TileSlice` (if it recorded any visible draws) and emits its
    /// `CompOp::DrawTileSlice` before inserting an interleaved `DrawPromotedCanvas`, `BackdropBlur`,
    /// or `DrawVectorLayer` op.
    fn seal_current_tile_slice(&mut self) {
        let builder = std::mem::replace(&mut self.cur_slice, StreamBuilder::new());
        self.cur_slice_opened_with_scopes = false;
        if !builder.has_any_draws() {
            return;
        }
        let sealed = builder.seal_closing_open_scopes(&self.inline_scopes);
        if sealed.is_empty_of_draws() {
            return;
        }
        let slice_id = self.slices.len() as u32;
        self.slices.push(sealed);
        self.comp_ops.push(CompOp::DrawTileSlice {
            slice_id,
            transform_id: 0,
            clip_id: 0,
            effect_id: 0,
        });
    }

    fn build_inline_clip_and_effect_nodes(&mut self, extra_opacity: f32) -> (u32, u32) {
        let clip_rect = self.current_inline_ancestor_clip();
        let clip_id = if let Some((rbox, rradii)) = self.current_inline_rounded_clip() {
            let outer_id = self.trees.push_clip(CompClipNode {
                parent: 0,
                transform_id: 0,
                local_rect: [
                    clip_rect.x0 as f32,
                    clip_rect.y0 as f32,
                    clip_rect.x1 as f32,
                    clip_rect.y1 as f32,
                ],
                radii: [0.0; 4],
                screen_clip: [0.0; 4],
                rounded_box: [0.0; 4],
                rounded_radii: [0.0; 4],
            });
            self.trees.push_clip(CompClipNode {
                parent: outer_id,
                transform_id: 0,
                local_rect: [
                    rbox.x0 as f32,
                    rbox.y0 as f32,
                    rbox.x1 as f32,
                    rbox.y1 as f32,
                ],
                radii: rradii,
                screen_clip: [0.0; 4],
                rounded_box: [0.0; 4],
                rounded_radii: [0.0; 4],
            })
        } else if (clip_rect.x0 - 0.0).abs() > 0.5
            || (clip_rect.y0 - 0.0).abs() > 0.5
            || (clip_rect.x1 - f64::from(self.width)).abs() > 0.5
            || (clip_rect.y1 - f64::from(self.height)).abs() > 0.5
        {
            self.trees.push_clip(CompClipNode {
                parent: 0,
                transform_id: 0,
                local_rect: [
                    clip_rect.x0 as f32,
                    clip_rect.y0 as f32,
                    clip_rect.x1 as f32,
                    clip_rect.y1 as f32,
                ],
                radii: [0.0; 4],
                screen_clip: [0.0; 4],
                rounded_box: [0.0; 4],
                rounded_radii: [0.0; 4],
            })
        } else {
            0
        };

        let eff_opacity = (self.current_inline_opacity() * extra_opacity).clamp(0.0, 1.0);
        let effect_id = if (eff_opacity - 1.0).abs() > 1e-4 {
            self.trees.push_effect(CompEffectNode {
                parent: 0,
                dom_node_id: 0,
                opacity: eff_opacity,
                world_opacity: eff_opacity,
                blend_mode: 0,
                has_backdrop_blur: false,
                backdrop_sigma: 0.0,
            })
        } else {
            0
        };
        (clip_id, effect_id)
    }

    fn resolve_paint(&mut self, paint: PaintRef<'_>) -> PaintType {
        match paint {
            Paint::Solid(color) => PaintType::Solid(color),
            Paint::Gradient(gradient) => PaintType::Gradient(gradient.clone()),
            Paint::Image(image) => {
                let src = image.image;
                let key = src.data.id();
                let (id_num, already_uploaded) =
                    self.image_cache.resolve(key, src.width, src.height);
                if self.emitted_image_ids.insert(id_num) {
                    if already_uploaded {
                        self.bitmaps.push(DirectGpuImage {
                            id: id_num,
                            blob_id: key,
                            width: src.width,
                            height: src.height,
                            rgba: Vec::new(),
                        });
                    } else if let ImageSource::Pixmap(pixmap) =
                        ImageSource::from_peniko_image_data(src)
                    {
                        self.bitmaps.push(DirectGpuImage {
                            id: id_num,
                            blob_id: key,
                            width: src.width,
                            height: src.height,
                            rgba: pixmap.data_as_u8_slice().to_vec(),
                        });
                    } else {
                        return PaintType::Solid(Color::TRANSPARENT);
                    }
                }
                PaintType::Image(ImageBrush {
                    image: ImageSource::external_texture(
                        vello_common::TextureId(u64::from(id_num)),
                        RectU16::new(0, 0, src.width as u16, src.height as u16),
                        true,
                    ),
                    sampler: image.sampler,
                })
            }
            Paint::Custom(custom) => {
                let Some(texture) = custom.downcast_ref::<blitz_paint::CanvasTexture>() else {
                    return PaintType::Solid(Color::TRANSPARENT);
                };
                let id = texture.id as u32;
                if !self.inline_canvas_textures.contains(&id) {
                    self.inline_canvas_textures.push(id);
                }
                PaintType::Image(ImageBrush {
                    image: ImageSource::external_texture(
                        vello_common::TextureId((1u64 << 32) | texture.id),
                        RectU16::new(0, 0, texture.width as u16, texture.height as u16),
                        true,
                    ),
                    sampler: Default::default(),
                })
            }
            Paint::Resource(_) => PaintType::Solid(Color::TRANSPARENT),
        }
    }

    fn try_decouple_l3_backdrop_blur(
        &mut self,
        blend: BlendMode,
        alpha: f32,
        transform: Affine,
        clip: &impl Shape,
        filter: &Option<Arc<Filter>>,
        backdrop_filter: &Filter,
    ) -> bool {
        if !self.backdrop
            || self.recording_layer.is_some()
            || self.inline_has_non_splittable_scope()
            || filter.is_some()
            || blend != BlendMode::default()
            || alpha <= 0.0
        {
            return false;
        }
        let ancestor_clip = self.current_inline_ancestor_clip();
        let Some((std_dev_local, color_matrix_rows)) =
            extract_decoupled_backdrop_filter(backdrop_filter)
        else {
            return false;
        };
        let Some((local_rect, local_radii)) = extract_axis_aligned_rounded_rect(clip) else {
            return false;
        };
        let Some((screen_rect, scale)) = transform_axis_aligned_rect(transform, local_rect) else {
            return false;
        };
        let visible = screen_rect.intersect(ancestor_clip);
        if visible.width() <= 0.5 || visible.height() <= 0.5 {
            return true;
        }
        let max_r = (0.5 * screen_rect.width().min(screen_rect.height())) as f32;
        let radii = [
            (local_radii[0] * scale).clamp(0.0, max_r),
            (local_radii[1] * scale).clamp(0.0, max_r),
            (local_radii[2] * scale).clamp(0.0, max_r),
            (local_radii[3] * scale).clamp(0.0, max_r),
        ];
        let blur_rect = DirectGpuBackdropBlurRect {
            x0: screen_rect.x0 as f32,
            y0: screen_rect.y0 as f32,
            x1: screen_rect.x1 as f32,
            y1: screen_rect.y1 as f32,
            clip_x0: visible.x0 as f32,
            clip_y0: visible.y0 as f32,
            clip_x1: visible.x1 as f32,
            clip_y1: visible.y1 as f32,
            radii,
            std_deviation: (std_dev_local * scale).max(0.25),
            opacity: alpha.clamp(0.0, 1.0),
            color_matrix_rows,
        };
        self.insert_decoupled_backdrop_blur_rect(blur_rect);
        true
    }

    fn insert_decoupled_backdrop_blur_rect(&mut self, blur_rect: DirectGpuBackdropBlurRect) {
        let slices_before = self.slices.len();
        let ops_before = self.cur_slice.stream.ops.len();
        let visible = Rect::new(
            f64::from(blur_rect.clip_x0),
            f64::from(blur_rect.clip_y0),
            f64::from(blur_rect.clip_x1),
            f64::from(blur_rect.clip_y1),
        );
        let (clip_id, effect_id) = if self.inline_scopes.is_empty() {
            (0, 0)
        } else {
            self.build_inline_clip_and_effect_nodes(1.0)
        };

        // L3 Single-Authority Z-Order Compositor:
        // - If `self.cur_slice` recorded any draw overlapping `visible`, seal `self.cur_slice`
        //   FIRST so it composites onto `target` BEFORE `BackdropBlur` samples `target`.
        // - Otherwise keep `self.cur_slice` unsealed and commute `blur_rect` backward across any
        //   disjoint `CompOp`s so sibling HUD glass cards coalesce into a single 2D-clustered blur
        //   pass and share a single sparse `TileSlice`!
        if self.cur_slice.intersects_draw_bounds(visible) {
            self.seal_current_tile_slice();
            if let Some(last) = self.seen_nodes.last_mut() {
                if matches!(last.owner, NodeOwner::InlineSlice(_)) {
                    last.owner = NodeOwner::InlineSlice(self.slices.len() as u32);
                }
            }
            self.comp_ops.push(CompOp::BackdropBlur {
                rects: vec![blur_rect.clone()],
                clip_id,
                effect_id,
            });
        } else {
            let resolve_node_world = |trees: &CompPropertyTrees, mut tid: u32| -> Affine {
                let mut chain: Vec<[f32; 6]> = Vec::new();
                let mut guard = 0usize;
                while tid != 0 && guard < trees.transforms.len() {
                    let Some(n) = trees.transforms.get(tid as usize) else {
                        break;
                    };
                    let pre = Affine::translate((
                        f64::from(n.pre_translate[0]),
                        f64::from(n.pre_translate[1]),
                    ));
                    let loc = Affine::new([
                        f64::from(n.local[0]),
                        f64::from(n.local[1]),
                        f64::from(n.local[2]),
                        f64::from(n.local[3]),
                        f64::from(n.local[4]),
                        f64::from(n.local[5]),
                    ]);
                    let mut post_x = f64::from(n.post_translate[0]);
                    let mut post_y = f64::from(n.post_translate[1]);
                    if n.scroll_id != 0 {
                        if let Some(sc) = trees.scrolls.get(n.scroll_id as usize) {
                            post_x -= f64::from(sc.scroll_offset[0]);
                            post_y -= f64::from(sc.scroll_offset[1]);
                        }
                    }
                    let post = Affine::translate((post_x, post_y));
                    let step = post * loc * pre;
                    let c = step.as_coeffs();
                    chain.push([
                        c[0] as f32,
                        c[1] as f32,
                        c[2] as f32,
                        c[3] as f32,
                        c[4] as f32,
                        c[5] as f32,
                    ]);
                    tid = n.parent;
                    guard += 1;
                }
                let mut acc = Affine::IDENTITY;
                for m in chain.into_iter().rev() {
                    acc *= Affine::new([
                        f64::from(m[0]),
                        f64::from(m[1]),
                        f64::from(m[2]),
                        f64::from(m[3]),
                        f64::from(m[4]),
                        f64::from(m[5]),
                    ]);
                }
                acc
            };

            let mut insert_idx = self.comp_ops.len();
            let mut merged = false;
            while insert_idx > 0 {
                let prev = &self.comp_ops[insert_idx - 1];
                match prev {
                    CompOp::BackdropBlur {
                        clip_id: pc,
                        effect_id: pe,
                        ..
                    } => {
                        if *pc == clip_id && *pe == effect_id {
                            if let CompOp::BackdropBlur { rects, .. } =
                                &mut self.comp_ops[insert_idx - 1]
                            {
                                rects.push(blur_rect.clone());
                                merged = true;
                            }
                            break;
                        }
                        insert_idx -= 1;
                    }
                    CompOp::DrawTileSlice { slice_id, .. } => {
                        let overlaps = self
                            .slices
                            .get(*slice_id as usize)
                            .is_some_and(|s| s.intersects_draw_bounds(visible));
                        if overlaps {
                            break;
                        }
                        insert_idx -= 1;
                    }
                    CompOp::DrawPromotedCanvas {
                        local_rect,
                        transform_id,
                        ..
                    }
                    | CompOp::DrawVectorLayer {
                        local_rect,
                        transform_id,
                        ..
                    } => {
                        let xf = resolve_node_world(&self.trees, *transform_id);
                        let r = Rect::new(
                            f64::from(local_rect[0]),
                            f64::from(local_rect[1]),
                            f64::from(local_rect[2]),
                            f64::from(local_rect[3]),
                        );
                        if rects_overlap_gt_half(transform_bbox(xf, r), visible) {
                            break;
                        }
                        insert_idx -= 1;
                    }
                }
            }
            if !merged {
                self.comp_ops.insert(
                    insert_idx,
                    CompOp::BackdropBlur {
                        rects: vec![blur_rect.clone()],
                        clip_id,
                        effect_id,
                    },
                );
            }
        }
        if !self.subtree_checkpoints.is_empty() {
            self.emitted_blurs_log.push(EmittedBlurRecord {
                rect: blur_rect,
                slices_before,
                ops_before,
                slices_after: self.slices.len(),
            });
        }
    }

    pub fn finish(mut self) -> CompositorFrameOutput {
        if self.has_vello_backdrop_filter {
            // Exotic rotated backdrop-filter detected: signal caller to run single-scene fallback.
            return CompositorFrameOutput::Clean;
        }

        // Seal final trailing TileSlice if non-empty.
        self.seal_current_tile_slice();

        let frame_idx = self.state.frame_index.wrapping_add(1).max(1);
        self.state.frame_index = frame_idx;

        let full_invalidate = self.full_invalidate;

        // 1. Single-pass `DamageRect = old_bbox U new_bbox` + `node_history` update (0 HashSet allocs!).
        let mut damage = DamageRectList::default();
        if full_invalidate {
            damage.push(self.viewport_rect, self.viewport_rect);
        }
        let vp_rect = self.viewport_rect;
        for cur in &self.seen_nodes {
            if let Some(slot) = self.state.node_history.get_mut(&cur.node_id) {
                let prev = *slot;
                if !full_invalidate {
                    let stayed_same_promoted_layer = matches!(
                        (prev.owner, cur.owner),
                        (NodeOwner::PromotedLayer(a), NodeOwner::PromotedLayer(b)) if a == b
                    );
                    if !stayed_same_promoted_layer {
                        let moved = (prev.screen_bbox.x0 - cur.screen_bbox.x0).abs() > 0.05
                            || (prev.screen_bbox.y0 - cur.screen_bbox.y0).abs() > 0.05
                            || (prev.screen_bbox.x1 - cur.screen_bbox.x1).abs() > 0.05
                            || (prev.screen_bbox.y1 - cur.screen_bbox.y1).abs() > 0.05;
                        let mutated = prev.self_visual_key != cur.self_visual_key
                            || prev.owner != cur.owner
                            || prev.opacity_bits != cur.opacity_bits
                            || prev.transform_bits != cur.transform_bits;
                        if moved || mutated {
                            if matches!(prev.owner, NodeOwner::InlineSlice(_)) {
                                damage.push(prev.screen_bbox, vp_rect);
                            }
                            if matches!(cur.owner, NodeOwner::InlineSlice(_)) {
                                damage.push(cur.screen_bbox, vp_rect);
                            }
                        }
                    }
                }
                let comp_changed = prev.transform_bits != cur.transform_bits
                    || prev.opacity_bits != cur.opacity_bits;
                let content_same =
                    cur.local_content_key != 0 && prev.local_content_key == cur.local_content_key;
                let (churn_streak, update_freq) = if comp_changed && content_same {
                    (
                        prev.churn_streak.saturating_add(1),
                        (prev.update_freq * 0.75 + 1.0).min(4.0),
                    )
                } else if comp_changed {
                    (prev.churn_streak, (prev.update_freq * 0.8 + 0.5).min(4.0))
                } else {
                    (prev.churn_streak, prev.update_freq * 0.9)
                };
                *slot = NodePaintHistory {
                    self_visual_key: cur.self_visual_key,
                    local_content_key: cur.local_content_key,
                    screen_bbox: cur.screen_bbox,
                    owner: cur.owner,
                    transform_bits: cur.transform_bits,
                    opacity_bits: cur.opacity_bits,
                    churn_streak,
                    update_freq,
                    last_seen_frame: frame_idx,
                };
            } else {
                if !full_invalidate && matches!(cur.owner, NodeOwner::InlineSlice(_)) {
                    damage.push(cur.screen_bbox, vp_rect);
                }
                self.state.node_history.insert(
                    cur.node_id,
                    NodePaintHistory {
                        self_visual_key: cur.self_visual_key,
                        local_content_key: cur.local_content_key,
                        screen_bbox: cur.screen_bbox,
                        owner: cur.owner,
                        transform_bits: cur.transform_bits,
                        opacity_bits: cur.opacity_bits,
                        churn_streak: 0,
                        update_freq: 0.0,
                        last_seen_frame: frame_idx,
                    },
                );
            }
        }
        // Removed or newly-hidden elements did not get `last_seen_frame == frame_idx`: clear old_bbox!
        if !full_invalidate {
            self.state.node_history.retain(|_, prev| {
                if prev.last_seen_frame == frame_idx {
                    true
                } else {
                    if matches!(prev.owner, NodeOwner::InlineSlice(_)) {
                        damage.push(prev.screen_bbox, vp_rect);
                    }
                    false
                }
            });
        }

        // Prune retired resident vector layers so hidden/removed/demoted layers immediately free!
        if !self.state.resident_layers.is_empty() {
            let admitted = &self.admitted_layers;
            self.state
                .resident_layers
                .retain(|lid, _| admitted.iter().any(|(alid, ..)| *alid == lid));
        }

        // 2. Discover non-empty 512x512 Sparse Tiles per `TileSlice` & determine dirty tiles!
        let cols = self.width.max(1).div_ceil(UI_TILE_SIZE);
        let rows = self.height.max(1).div_ceil(UI_TILE_SIZE);

        struct DirtyJob {
            target: CompRasterTarget,
            source: ReplaySourceKind,
            source_cull: Rect,
            origin_in_source: (f64, f64),
            alloc_w: u16,
            alloc_h: u16,
            apron_pad: u16,
            dst_offset: (u32, u32),
            copy_size: (u32, u32),
        }

        let mut active_tiles = Vec::new();
        let mut next_tile_fps: FastHashMap<CompTileKey, u64> = FastHashMap::default();
        let mut next_slice_cache: Vec<(u64, Rect, Vec<(CompActiveTile, u64)>)> =
            Vec::with_capacity(self.slices.len());
        let mut dirty_jobs: Vec<DirtyJob> = Vec::new();
        let mut tile_vram_bytes = 0usize;

        for (sid_usize, slice_stream) in self.slices.iter().enumerate() {
            let Some(slice_bounds) = slice_stream.total_bounds else {
                next_slice_cache.push((0, Rect::ZERO, Vec::new()));
                continue;
            };
            let mut slice_digest = 0xCBF29CE484222325u64;
            for bop in &slice_stream.ops {
                fp_mix(&mut slice_digest, bop.op_fp);
                fp_rect(&mut slice_digest, bop.bbox);
            }
            if !full_invalidate
                && let Some((prev_digest, prev_bounds, cached_tiles)) =
                    self.state.slice_tile_cache.get(sid_usize)
                && *prev_digest == slice_digest
                && *prev_bounds == slice_bounds
                && cached_tiles
                    .iter()
                    .all(|(at, fp)| self.state.tile_fingerprints.get(&at.key) == Some(fp))
            {
                for &(at, fp) in cached_tiles {
                    active_tiles.push(at);
                    tile_vram_bytes += (usize::from(at.width)) * (usize::from(at.height)) * 4;
                    next_tile_fps.insert(at.key, fp);
                }
                next_slice_cache.push((slice_digest, slice_bounds, cached_tiles.clone()));
                continue;
            }
            let mut slice_cached_tiles: Vec<(CompActiveTile, u64)> = Vec::new();
            let slice_id = sid_usize as u32;
            let min_tx = ((slice_bounds.x0.floor().max(0.0) as u32) / UI_TILE_SIZE).min(cols - 1);
            let max_tx = (((slice_bounds.x1.ceil().max(1.0) as u32).saturating_sub(1))
                / UI_TILE_SIZE)
                .min(cols - 1);
            let min_ty = ((slice_bounds.y0.floor().max(0.0) as u32) / UI_TILE_SIZE).min(rows - 1);
            let max_ty = (((slice_bounds.y1.ceil().max(1.0) as u32).saturating_sub(1))
                / UI_TILE_SIZE)
                .min(rows - 1);

            for ty in min_ty..=max_ty {
                for tx in min_tx..=max_tx {
                    let x0 = tx * UI_TILE_SIZE;
                    let y0 = ty * UI_TILE_SIZE;
                    let x1 = (x0 + UI_TILE_SIZE).min(self.width);
                    let y1 = (y0 + UI_TILE_SIZE).min(self.height);
                    let tw = (x1 - x0).max(1) as u16;
                    let th = (y1 - y0).max(1) as u16;
                    let tile_rect =
                        Rect::new(f64::from(x0), f64::from(y0), f64::from(x1), f64::from(y1));

                    // Compute exact per-tile op fingerprint & filter apron pad; skip empty tiles!
                    let mut has_draw_in_tile = false;
                    let mut tile_fp = 0xCBF29CE484222325u64;
                    fp_mix(
                        &mut tile_fp,
                        (u64::from(slice_id) << 32) | (u64::from(tx) << 16) | u64::from(ty),
                    );
                    let mut max_filter_pad = 0u16;
                    slice_stream.accumulate_tile_info(
                        tile_rect,
                        (0.0, 0.0),
                        &mut tile_fp,
                        &mut max_filter_pad,
                        &mut has_draw_in_tile,
                    );

                    if !has_draw_in_tile {
                        // Sparse Tile Pool invariant: pure transparent tile allocates 0 bytes VRAM!
                        continue;
                    }

                    let key = CompTileKey {
                        slice_id,
                        tx: tx as u16,
                        ty: ty as u16,
                    };
                    let at = CompActiveTile {
                        key,
                        width: tw,
                        height: th,
                    };
                    active_tiles.push(at);
                    slice_cached_tiles.push((at, tile_fp));
                    tile_vram_bytes += (usize::from(tw)) * (usize::from(th)) * 4;
                    next_tile_fps.insert(key, tile_fp);

                    let prev_fp = self.state.tile_fingerprints.get(&key).copied();
                    let was_allocated = prev_fp.is_some() && !full_invalidate;
                    let fp_changed = prev_fp != Some(tile_fp);
                    if !fp_changed && was_allocated {
                        continue;
                    }

                    // Determine whether a sub-tile partial rect update can be used cleanly.
                    let sub_partial = if was_allocated && max_filter_pad == 0 {
                        damage.intersect_rect(tile_rect).and_then(|d| {
                            let lx0 = ((d.x0 - f64::from(x0)).floor().max(0.0) as u16).min(tw);
                            let ly0 = ((d.y0 - f64::from(y0)).floor().max(0.0) as u16).min(th);
                            let lx1 = ((d.x1 - f64::from(x0)).ceil().max(0.0) as u16).min(tw);
                            let ly1 = ((d.y1 - f64::from(y0)).ceil().max(0.0) as u16).min(th);
                            let sub_w = lx1.saturating_sub(lx0);
                            let sub_h = ly1.saturating_sub(ly0);
                            if sub_w > 0
                                && sub_h > 0
                                && (u32::from(sub_w) * u32::from(sub_h))
                                    < (u32::from(tw) * u32::from(th) * 3 / 5)
                            {
                                Some([lx0, ly0, lx1, ly1])
                            } else {
                                None
                            }
                        })
                    } else {
                        None
                    };

                    if let Some([lx0, ly0, lx1, ly1]) = sub_partial {
                        let sub_w = lx1 - lx0;
                        let sub_h = ly1 - ly0;
                        let sx0 = f64::from(x0) + f64::from(lx0);
                        let sy0 = f64::from(y0) + f64::from(ly0);
                        dirty_jobs.push(DirtyJob {
                            target: CompRasterTarget::Tile {
                                key,
                                width: tw,
                                height: th,
                                partial_rect: Some([lx0, ly0, lx1, ly1]),
                                ink: None,
                            },
                            source: ReplaySourceKind::Slice(slice_id),
                            source_cull: Rect::new(
                                sx0,
                                sy0,
                                sx0 + f64::from(sub_w),
                                sy0 + f64::from(sub_h),
                            ),
                            origin_in_source: (sx0, sy0),
                            alloc_w: sub_w,
                            alloc_h: sub_h,
                            apron_pad: 0,
                            dst_offset: (u32::from(lx0), u32::from(ly0)),
                            copy_size: (u32::from(sub_w), u32::from(sub_h)),
                        });
                    } else {
                        let pad = max_filter_pad;
                        let pad_f = f64::from(pad);
                        let alloc_w = tw.saturating_add(pad.saturating_mul(2)).min(MAX_ATLAS_DIM as u16);
                        let alloc_h = th.saturating_add(pad.saturating_mul(2)).min(MAX_ATLAS_DIM as u16);
                        let sx0 = f64::from(x0) - pad_f;
                        let sy0 = f64::from(y0) - pad_f;
                        dirty_jobs.push(DirtyJob {
                            target: CompRasterTarget::Tile {
                                key,
                                width: tw,
                                height: th,
                                partial_rect: None,
                                ink: None,
                            },
                            source: ReplaySourceKind::Slice(slice_id),
                            source_cull: Rect::new(
                                sx0,
                                sy0,
                                f64::from(x1) + pad_f,
                                f64::from(y1) + pad_f,
                            ),
                            origin_in_source: (sx0, sy0),
                            alloc_w,
                            alloc_h,
                            apron_pad: pad,
                            dst_offset: (0, 0),
                            copy_size: (u32::from(tw), u32::from(th)),
                        });
                    }
                }
            }
            next_slice_cache.push((slice_digest, slice_bounds, slice_cached_tiles));
        }

        self.state.slice_tile_cache = next_slice_cache;
        let dirty_tile_count = dirty_jobs.len();

        // 3. Collect dirty Promoted Vector Layers
        let mut active_vector_layers = Vec::with_capacity(self.admitted_layers.len());
        let mut dirty_layer_count = 0usize;
        for &(layer_id, lw, lh, _vram, is_dirty) in &self.admitted_layers {
            active_vector_layers.push(CompActiveVectorLayer {
                layer_id,
                width: lw,
                height: lh,
            });
            if is_dirty || full_invalidate {
                dirty_layer_count += 1;
                dirty_jobs.push(DirtyJob {
                    target: CompRasterTarget::VectorLayer {
                        layer_id,
                        width: lw,
                        height: lh,
                    },
                    source: ReplaySourceKind::VectorLayer(layer_id),
                    source_cull: Rect::new(0.0, 0.0, f64::from(lw), f64::from(lh)),
                    origin_in_source: (0.0, 0.0),
                    alloc_w: lw,
                    alloc_h: lh,
                    apron_pad: 0,
                    dst_offset: (0, 0),
                    copy_size: (u32::from(lw), u32::from(lh)),
                });
            }
        }

        self.state.tile_fingerprints = next_tile_fps;

        // Compute overall compositor op + tree signature to detect 100% clean no-op frames vs
        // Compositor-Only frames!
        let mut ops_sig = 0xCBF29CE484222325u64;
        fp_mix(&mut ops_sig, self.comp_ops.len() as u64);
        fp_mix(&mut ops_sig, active_tiles.len() as u64);
        fp_mix(&mut ops_sig, active_vector_layers.len() as u64);
        for op in &self.comp_ops {
            match op {
                CompOp::DrawTileSlice {
                    slice_id,
                    transform_id,
                    clip_id,
                    effect_id,
                } => {
                    fp_mix(&mut ops_sig, 1);
                    fp_mix(&mut ops_sig, u64::from(*slice_id));
                    fp_mix(&mut ops_sig, u64::from(*transform_id));
                    fp_mix(&mut ops_sig, u64::from(*clip_id));
                    fp_mix(&mut ops_sig, u64::from(*effect_id));
                }
                CompOp::DrawPromotedCanvas {
                    tagged_tex_id,
                    local_rect,
                    radii,
                    transform_id,
                    clip_id,
                    effect_id,
                    ..
                } => {
                    fp_mix(&mut ops_sig, 2);
                    fp_mix(&mut ops_sig, u64::from(*tagged_tex_id));
                    for v in local_rect.iter().chain(radii.iter()) {
                        fp_mix(&mut ops_sig, u64::from(v.to_bits()));
                    }
                    fp_mix(&mut ops_sig, u64::from(*transform_id));
                    fp_mix(&mut ops_sig, u64::from(*clip_id));
                    fp_mix(&mut ops_sig, u64::from(*effect_id));
                }
                CompOp::BackdropBlur {
                    rects,
                    clip_id,
                    effect_id,
                } => {
                    fp_mix(&mut ops_sig, 3);
                    fp_mix(&mut ops_sig, rects.len() as u64);
                    for r in rects {
                        for v in [
                            r.x0,
                            r.y0,
                            r.x1,
                            r.y1,
                            r.clip_x0,
                            r.clip_y0,
                            r.clip_x1,
                            r.clip_y1,
                            r.std_deviation,
                            r.opacity,
                        ] {
                            fp_mix(&mut ops_sig, u64::from(v.to_bits()));
                        }
                    }
                    fp_mix(&mut ops_sig, u64::from(*clip_id));
                    fp_mix(&mut ops_sig, u64::from(*effect_id));
                }
                CompOp::DrawVectorLayer {
                    layer_id,
                    local_rect,
                    radii,
                    transform_id,
                    clip_id,
                    effect_id,
                } => {
                    fp_mix(&mut ops_sig, 4);
                    fp_mix(&mut ops_sig, *layer_id);
                    for v in local_rect.iter().chain(radii.iter()) {
                        fp_mix(&mut ops_sig, u64::from(v.to_bits()));
                    }
                    fp_mix(&mut ops_sig, u64::from(*transform_id));
                    fp_mix(&mut ops_sig, u64::from(*clip_id));
                    fp_mix(&mut ops_sig, u64::from(*effect_id));
                }
            }
        }

        let uploaded_bitmap_bytes: usize = self.bitmaps.iter().map(|b| b.rgba.len()).sum();

        if dirty_jobs.is_empty() && uploaded_bitmap_bytes == 0 && !full_invalidate {
            let trees_same = self
                .state
                .last_trees
                .as_ref()
                .is_some_and(|prev| prev == &self.trees);
            if trees_same && self.state.last_ops_signature == ops_sig {
                return CompositorFrameOutput::Clean;
            }
            // COMPOSITOR-ONLY FRAME! Pure `transform`, `opacity`, or `scroll` changed on promoted
            // layers -> increment `compositor_epoch`, emit 0 Vello raster work!
            self.state.compositor_epoch = self.state.compositor_epoch.wrapping_add(1).max(1);
            self.state.last_ops_signature = ops_sig;
            self.state.last_trees = Some(self.trees.clone());
            self.state.diagnostics = UiCompositorDiagnostics {
                compositor_epoch: self.state.compositor_epoch,
                compositor_only_frame: true,
                full_invalidate: false,
                damage_rects: Vec::new(),
                active_tile_count: active_tiles.len(),
                dirty_tile_count: 0,
                promoted_layer_count: active_vector_layers.len(),
                dirty_layer_count: 0,
                demoted_layer_count: self.demoted_count,
                layer_vram_bytes: self.admitted_vram_bytes,
                tile_vram_bytes,
                compositor_op_count: self.comp_ops.len(),
            };
            return CompositorFrameOutput::CompositorOnly(CompPlan {
                ui_width: self.width,
                ui_height: self.height,
                scale_bits: self.scale_bits,
                compositor_epoch: self.state.compositor_epoch,
                full_invalidate: false,
                trees: self.trees,
                ops: self.comp_ops,
                active_tiles,
                active_vector_layers,
            });
        }

        self.state.compositor_epoch = self.state.compositor_epoch.wrapping_add(1).max(1);
        self.state.last_ops_signature = ops_sig;
        self.state.last_trees = Some(self.trees.clone());
        self.state.diagnostics = UiCompositorDiagnostics {
            compositor_epoch: self.state.compositor_epoch,
            compositor_only_frame: false,
            full_invalidate,
            damage_rects: damage
                .rects
                .iter()
                .map(|r| [r.x0 as f32, r.y0 as f32, r.x1 as f32, r.y1 as f32])
                .collect(),
            active_tile_count: active_tiles.len(),
            dirty_tile_count,
            promoted_layer_count: active_vector_layers.len(),
            dirty_layer_count,
            demoted_layer_count: self.demoted_count,
            layer_vram_bytes: self.admitted_vram_bytes,
            tile_vram_bytes,
            compositor_op_count: self.comp_ops.len(),
        };

        let base_plan = CompPlan {
            ui_width: self.width,
            ui_height: self.height,
            scale_bits: self.scale_bits,
            compositor_epoch: self.state.compositor_epoch,
            full_invalidate,
            trees: self.trees,
            ops: self.comp_ops,
            active_tiles,
            active_vector_layers,
        };

        let slices_arc = Arc::new(self.slices);
        let layers_arc = Arc::new(self.recorded_layers);

        // Fast Single-Target Direct Path (zero intermediate scratch copy!)
        if dirty_jobs.len() == 1 && dirty_jobs[0].apron_pad == 0 {
            let job = &dirty_jobs[0];
            let (scene_w, scene_h, atlas_clip, offset) = match job.target {
                CompRasterTarget::Tile {
                    width,
                    height,
                    partial_rect: Some([lx0, ly0, lx1, ly1]),
                    ..
                } => (
                    width,
                    height,
                    Rect::new(
                        f64::from(lx0),
                        f64::from(ly0),
                        f64::from(lx1),
                        f64::from(ly1),
                    ),
                    (
                        f64::from(lx0) - job.origin_in_source.0,
                        f64::from(ly0) - job.origin_in_source.1,
                    ),
                ),
                CompRasterTarget::Tile { width, height, .. }
                | CompRasterTarget::VectorLayer { width, height, .. } => (
                    width,
                    height,
                    Rect::new(0.0, 0.0, f64::from(width), f64::from(height)),
                    (-job.origin_in_source.0, -job.origin_in_source.1),
                ),
            };
            let batch = CompRecordedRasterBatch {
                plan: base_plan,
                raster_plan: CompRasterBatchPlan::DirectSingle { target: job.target },
                scene_width: scene_w,
                scene_height: scene_h,
                slices: slices_arc,
                vector_layers: layers_arc,
                patches: vec![ScheduledReplayPatch {
                    source: job.source,
                    atlas_clip,
                    source_cull: job.source_cull,
                    offset,
                }],
                bitmaps: self.bitmaps,
                inline_canvas_textures: self.inline_canvas_textures,
            };
            return CompositorFrameOutput::RasterBatches(vec![batch]);
        }

        // Shelf-pack multiple dirty tiles/layers (or single tile with filter apron) into <= 4096x4096 batches.
        let mut batches = Vec::new();
        let extent = |job: &DirtyJob| {
            (
                u32::from(job.alloc_w).clamp(1, MAX_ATLAS_DIM),
                u32::from(job.alloc_h).clamp(1, MAX_ATLAS_DIM),
            )
        };
        let limit = shelf_limit(dirty_jobs.iter().map(extent));
        let mut page = Shelf::default();
        let mut cur_copies = Vec::new();
        let mut cur_patches = Vec::new();
        let mut first_batch = true;

        for job in dirty_jobs {
            let (jw, jh) = extent(&job);
            let (ax, ay) = if let Some(origin) = page.place(limit, jw, jh) {
                origin
            } else {
                let (bw, bh) = page.size();
                let mut plan_chunk = base_plan.clone();
                if !first_batch {
                    plan_chunk.full_invalidate = false;
                }
                first_batch = false;
                let batch_bitmaps = std::mem::take(&mut self.bitmaps);
                self.bitmaps = batch_bitmaps
                    .iter()
                    .map(|im| DirectGpuImage {
                        id: im.id,
                        blob_id: im.blob_id,
                        width: im.width,
                        height: im.height,
                        rgba: Vec::new(),
                    })
                    .collect();
                batches.push(CompRecordedRasterBatch {
                    plan: plan_chunk,
                    raster_plan: CompRasterBatchPlan::BatchAtlas {
                        batch_width: bw,
                        batch_height: bh,
                        copies: std::mem::take(&mut cur_copies),
                    },
                    scene_width: bw,
                    scene_height: bh,
                    slices: Arc::clone(&slices_arc),
                    vector_layers: Arc::clone(&layers_arc),
                    patches: std::mem::take(&mut cur_patches),
                    bitmaps: batch_bitmaps,
                    inline_canvas_textures: self.inline_canvas_textures.clone(),
                });
                page = Shelf::default();
                page.place(limit, jw, jh).expect("patch fits an empty page")
            };

            let pad_u32 = u32::from(job.apron_pad);
            cur_copies.push(CompRasterAtlasCopy {
                target: job.target,
                atlas_src_x: ax + pad_u32,
                atlas_src_y: ay + pad_u32,
                dst_x: job.dst_offset.0,
                dst_y: job.dst_offset.1,
                copy_w: job.copy_size.0,
                copy_h: job.copy_size.1,
            });
            cur_patches.push(ScheduledReplayPatch {
                source: job.source,
                atlas_clip: Rect::new(
                    f64::from(ax),
                    f64::from(ay),
                    f64::from(ax + jw),
                    f64::from(ay + jh),
                ),
                source_cull: job.source_cull,
                offset: (
                    f64::from(ax) - job.origin_in_source.0,
                    f64::from(ay) - job.origin_in_source.1,
                ),
            });
        }

        let (bw, bh) = page.size();
        let mut final_plan = base_plan;
        if !first_batch {
            final_plan.full_invalidate = false;
        }
        batches.push(CompRecordedRasterBatch {
            plan: final_plan,
            raster_plan: CompRasterBatchPlan::BatchAtlas {
                batch_width: bw,
                batch_height: bh,
                copies: cur_copies,
            },
            scene_width: bw,
            scene_height: bh,
            slices: slices_arc,
            vector_layers: layers_arc,
            patches: cur_patches,
            bitmaps: self.bitmaps,
            inline_canvas_textures: self.inline_canvas_textures,
        });

        CompositorFrameOutput::RasterBatches(batches)
    }

    pub fn had_exotic_backdrop_fallback(&self) -> bool {
        self.has_vello_backdrop_filter
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_replayed_comp_subtree(
        &mut self,
        offset: (f64, f64),
        leading_blur: Option<DirectGpuBackdropBlurRect>,
        chunk: Arc<RecordedStream>,
        max_filter_pad: u16,
        all_seen_nodes: &[SeenNodeFrameInfo],
        images: &[(u32, u64, u32, u32)],
        inline_canvas_textures: &[u32],
    ) {
        if let Some(blur_rect) = leading_blur {
            self.insert_decoupled_backdrop_blur_rect(blur_rect);
        }
        let has_offset = offset.0 != 0.0 || offset.1 != 0.0;
        let off_vec = Vec2::new(offset.0, offset.1);

        if let Some(mut sb) = chunk.total_bounds {
            self.ensure_cur_slice_scopes_open();
            let mut op_fp = chunk.stream_fp;
            if has_offset {
                sb = sb + off_vec;
                fp_mix(&mut op_fp, offset.0.to_bits());
                fp_mix(&mut op_fp, offset.1.to_bits());
            }
            fp_mix(&mut self.cur_slice.stream.stream_fp, op_fp);
            fp_rect(&mut self.cur_slice.stream.stream_fp, sb);
            self.cur_slice.stream.ops.push(BoundedOp {
                kind: BoundedOpKind::Subtree {
                    stream: chunk,
                    offset,
                },
                bbox: sb,
                pop_idx: 0,
                op_fp,
                filter_pad: max_filter_pad,
            });
            if let Some((_, parent_bbox, _)) = self.cur_slice.open_push_indices.last_mut() {
                *parent_bbox = Some(match *parent_bbox {
                    Some(pb) => pb.union(sb),
                    None => sb,
                });
            } else {
                self.cur_slice.stream.total_bounds =
                    Some(match self.cur_slice.stream.total_bounds {
                        Some(tb) => tb.union(sb),
                        None => sb,
                    });
            }
        }

        for &(id_num, blob_id, w, h) in images {
            if self.emitted_image_ids.insert(id_num) {
                self.bitmaps.push(DirectGpuImage {
                    id: id_num,
                    blob_id,
                    width: w,
                    height: h,
                    rgba: Vec::new(),
                });
            }
        }
        for &cid in inline_canvas_textures {
            if !self.inline_canvas_textures.contains(&cid) {
                self.inline_canvas_textures.push(cid);
            }
        }

        let cur_owner = NodeOwner::InlineSlice(self.slices.len() as u32);
        self.seen_nodes.reserve(all_seen_nodes.len());
        for sn_ref in all_seen_nodes {
            let mut sn = sn_ref.clone();
            sn.owner = cur_owner;
            if has_offset {
                sn.screen_bbox = sn.screen_bbox + off_vec;
                sn.transform_bits[4] = (f64::from_bits(sn.transform_bits[4]) + offset.0).to_bits();
                sn.transform_bits[5] = (f64::from_bits(sn.transform_bits[5]) + offset.1).to_bits();
            }
            self.seen_nodes.push(sn);
        }
    }
}

impl RenderContext for LayeredCompositorRecorder<'_> {}

impl SubtreeCacheHook for LayeredCompositorRecorder<'_> {
    fn compositor_hooks_enabled(&self) -> bool {
        self.sub_doc_depth == 0
    }

    #[inline]
    fn is_resident_promoted_element(&self, node_id: u64) -> bool {
        self.state.resident_layers.contains_key(&node_id)
    }

    #[inline]
    fn is_resident_scroll_layer(&self, node_id: u64) -> bool {
        self.state
            .resident_layers
            .contains_key(&(node_id ^ SCROLL_CONTENT_LAYER_TAG))
    }

    fn enter_sub_document(&mut self) {
        self.sub_doc_depth = self.sub_doc_depth.saturating_add(1);
    }

    fn exit_sub_document(&mut self) {
        self.sub_doc_depth = self.sub_doc_depth.saturating_sub(1);
    }

    fn begin_element_compositor(&mut self, info: &ElementCompositorInfo) -> ElementPaintAction {
        let xf_coeffs = (info.parent_transform
            * Affine::translate(info.box_position)
            * info.local_css_transform)
            .as_coeffs();
        let transform_bits = [
            xf_coeffs[0].to_bits(),
            xf_coeffs[1].to_bits(),
            xf_coeffs[2].to_bits(),
            xf_coeffs[3].to_bits(),
            xf_coeffs[4].to_bits(),
            xf_coeffs[5].to_bits(),
        ];
        let opacity_bits = info.opacity.to_bits();

        if self.recording_layer.is_some() {
            return ElementPaintAction::Inline;
        }

        let non_splittable = self.inline_has_non_splittable_scope();
        let prev_hist = self.state.node_history.get(&info.node_id);
        let js_comp_churn = prev_hist.is_some_and(|prev| {
            let comp_changed =
                prev.transform_bits != transform_bits || prev.opacity_bits != opacity_bits;
            let content_same =
                info.local_content_key != 0 && prev.local_content_key == info.local_content_key;
            prev.churn_streak >= 1 || (comp_changed && content_same)
        });

        let wants_promotion = !non_splittable
            && !info.subtree_blocks_layer_promotion
            && !info.has_complex_isolation
            && !info.has_backdrop_filter
            && (info.will_change_transform_or_opacity
                || info.has_active_css_animation
                || js_comp_churn);

        if wants_promotion {
            // Add 1px transparent border around local ink bounds so rotated bilinear edges AA smoothly!
            let padded_ink = info.local_ink_bounds.inflate(1.0, 1.0);
            let ox = padded_ink.x0.floor();
            let oy = padded_ink.y0.floor();
            let lw_u32 = (padded_ink.x1.ceil() - ox).max(1.0) as u32;
            let lh_u32 = (padded_ink.y1.ceil() - oy).max(1.0) as u32;
            let max_dim = self.state.config.max_single_layer_dim.min(MAX_ATLAS_DIM);
            let vram = (lw_u32 as usize).saturating_mul(lh_u32 as usize).saturating_mul(4);

            if lw_u32 <= max_dim && lh_u32 <= max_dim {
                let within_count =
                    self.admitted_layers.len() < self.state.config.max_promoted_layers;
                let within_vram = self.admitted_vram_bytes.saturating_add(vram)
                    <= self.state.config.max_layer_vram_bytes;
                let allowed_by_priority = match self.priority_ranked_pool {
                    Some((ref set, reserved_vram)) => {
                        set.contains(&info.node_id)
                            || (!self.state.node_history.contains_key(&info.node_id)
                                && set.len() < self.state.config.max_promoted_layers
                                && reserved_vram.saturating_add(vram)
                                    <= self.state.config.max_layer_vram_bytes)
                    }
                    None => true,
                };

                if within_count && within_vram && allowed_by_priority {
                    let lw = lw_u32 as u16;
                    let lh = lh_u32 as u16;
                    let layer_origin = Vec2::new(ox, oy);

                    // Seal prior inline slice so Z-order is strictly preserved!
                    self.seal_current_tile_slice();

                    // Build TransformNode, ClipNode, EffectNode in the 4 flat Property Trees.
                    let p_coeffs = info.parent_transform.as_coeffs();
                    let parent_xf_id = if (p_coeffs[0] - 1.0).abs() > 1e-5
                        || p_coeffs[1].abs() > 1e-5
                        || p_coeffs[2].abs() > 1e-5
                        || (p_coeffs[3] - 1.0).abs() > 1e-5
                        || p_coeffs[4].abs() > 1e-5
                        || p_coeffs[5].abs() > 1e-5
                    {
                        self.trees.push_transform(CompTransformNode {
                            parent: 0,
                            dom_node_id: 0,
                            scroll_id: 0,
                            local: [
                                p_coeffs[0] as f32,
                                p_coeffs[1] as f32,
                                p_coeffs[2] as f32,
                                p_coeffs[3] as f32,
                                p_coeffs[4] as f32,
                                p_coeffs[5] as f32,
                            ],
                            pre_translate: [0.0, 0.0],
                            post_translate: [0.0, 0.0],
                            world: CompTransformNode::IDENTITY,
                        })
                    } else {
                        0
                    };
                    let l_coeffs = info.local_css_transform.as_coeffs();
                    let transform_id = self.trees.push_transform(CompTransformNode {
                        parent: parent_xf_id,
                        dom_node_id: info.node_id,
                        scroll_id: 0,
                        local: [
                            l_coeffs[0] as f32,
                            l_coeffs[1] as f32,
                            l_coeffs[2] as f32,
                            l_coeffs[3] as f32,
                            l_coeffs[4] as f32,
                            l_coeffs[5] as f32,
                        ],
                        pre_translate: [ox as f32, oy as f32],
                        post_translate: [info.box_position.x as f32, info.box_position.y as f32],
                        world: CompTransformNode::IDENTITY,
                    });
                    let (clip_id, effect_id) =
                        self.build_inline_clip_and_effect_nodes(info.opacity);

                    self.comp_ops.push(CompOp::DrawVectorLayer {
                        layer_id: info.node_id,
                        local_rect: [0.0, 0.0, f32::from(lw), f32::from(lh)],
                        radii: [0.0; 4],
                        transform_id,
                        clip_id,
                        effect_id,
                    });

                    self.seen_nodes.push(SeenNodeFrameInfo {
                        node_id: info.node_id,
                        self_visual_key: info.self_visual_key,
                        local_content_key: info.local_content_key,
                        screen_bbox: info.screen_ink_bbox,
                        owner: NodeOwner::PromotedLayer(info.node_id),
                        transform_bits,
                        opacity_bits,
                    });

                    let cache_hit = self.state.resident_layers.get(&info.node_id).is_some_and(
                        |res| {
                            res.width == lw
                                && res.height == lh
                                && (res.local_origin.x - ox).abs() <= 1e-3
                                && (res.local_origin.y - oy).abs() <= 1e-3
                                && res.content_key != 0
                                && res.content_key == info.local_content_key
                        },
                    );

                    self.admitted_vram_bytes += vram;
                    if cache_hit {
                        if let Some(res) = self.state.resident_layers.get_mut(&info.node_id) {
                            res.last_used_frame = self.state.frame_index + 1;
                            if self.full_invalidate {
                                if let Some(ref stream) = res.recorded {
                                    self.recorded_layers.insert(info.node_id, Arc::clone(stream));
                                }
                            }
                        }
                        self.admitted_layers
                            .push((info.node_id, lw, lh, vram, false));
                        return ElementPaintAction::SkipPromotedLayer;
                    }

                    self.admitted_layers
                        .push((info.node_id, lw, lh, vram, true));
                    self.state.resident_layers.insert(
                        info.node_id,
                        ResidentVectorLayer {
                            local_origin: layer_origin,
                            width: lw,
                            height: lh,
                            vram_bytes: vram,
                            content_key: info.local_content_key,
                            recorded: None,
                            last_used_frame: self.state.frame_index + 1,
                        },
                    );
                    self.recording_layer = Some(RecordingLayerTarget {
                        layer_id: info.node_id,
                        builder: StreamBuilder::new(),
                        scopes: Vec::new(),
                        bounds_rect: Rect::new(0.0, 0.0, f64::from(lw), f64::from(lh)),
                    });
                    return ElementPaintAction::RecordPromotedLayer {
                        layer_origin,
                        layer_size: (lw_u32, lh_u32),
                    };
                } else {
                    // Graceful budget demotion back to inline TileSlice!
                    self.demoted_count += 1;
                }
            }
        }

        let cur_slice_id = self.slices.len() as u32;
        self.seen_nodes.push(SeenNodeFrameInfo {
            node_id: info.node_id,
            self_visual_key: info.self_visual_key,
            local_content_key: info.local_content_key,
            screen_bbox: info.screen_ink_bbox,
            owner: NodeOwner::InlineSlice(cur_slice_id),
            transform_bits,
            opacity_bits,
        });
        ElementPaintAction::Inline
    }

    fn end_element_compositor(&mut self, node_id: u64, was_promoted: bool) {
        if was_promoted {
            if let Some(rl) = self.recording_layer.take() {
                debug_assert_eq!(rl.layer_id, node_id);
                let finished = Arc::new(rl.builder.seal_closing_open_scopes(&rl.scopes));
                if let Some(res) = self.state.resident_layers.get_mut(&node_id) {
                    res.recorded = Some(Arc::clone(&finished));
                }
                self.recorded_layers.insert(node_id, finished);
            }
        }
    }

    fn begin_scroll_content_compositor(
        &mut self,
        sinfo: &ScrollContentCompositorInfo,
    ) -> ElementPaintAction {
        if self.recording_layer.is_some()
            || self.inline_has_non_splittable_scope()
            || !sinfo.active_scroll
            || sinfo.subtree_blocks_layer_promotion
        {
            return ElementPaintAction::Inline;
        }
        let lw_u32 = sinfo.scroll_extent.0.ceil().max(1.0) as u32;
        let lh_u32 = sinfo.scroll_extent.1.ceil().max(1.0) as u32;
        let max_dim = self.state.config.max_single_layer_dim.min(MAX_ATLAS_DIM);
        if lw_u32 > max_dim || lh_u32 > max_dim {
            return ElementPaintAction::Inline;
        }
        let Some((screen_pad_box, scale)) =
            transform_axis_aligned_rect(sinfo.unscrolled_transform, sinfo.padding_clip_box)
        else {
            return ElementPaintAction::Inline;
        };
        if (scale - 1.0).abs() > 1e-3 {
            return ElementPaintAction::Inline;
        }
        let vram = (lw_u32 as usize).saturating_mul(lh_u32 as usize).saturating_mul(4);
        let within_count = self.admitted_layers.len() < self.state.config.max_promoted_layers;
        let within_vram =
            self.admitted_vram_bytes.saturating_add(vram) <= self.state.config.max_layer_vram_bytes;
        if !(within_count && within_vram) {
            self.demoted_count += 1;
            return ElementPaintAction::Inline;
        }

        let layer_id = sinfo.node_id ^ SCROLL_CONTENT_LAYER_TAG;
        let lw = lw_u32 as u16;
        let lh = lh_u32 as u16;
        self.seal_current_tile_slice();

        let scroll_id = self.trees.push_scroll(CompScrollNode {
            parent: 0,
            dom_node_id: sinfo.node_id,
            scroll_offset: [sinfo.scroll_offset.0 as f32, sinfo.scroll_offset.1 as f32],
            scroll_bounds: [0.0, 0.0, f32::from(lw), f32::from(lh)],
        });
        let u_coeffs = sinfo.unscrolled_transform.as_coeffs();
        let transform_id = self.trees.push_transform(CompTransformNode {
            parent: 0,
            dom_node_id: sinfo.node_id,
            scroll_id,
            local: CompTransformNode::IDENTITY,
            pre_translate: [0.0, 0.0],
            post_translate: [u_coeffs[4] as f32, u_coeffs[5] as f32],
            world: CompTransformNode::IDENTITY,
        });
        let (base_clip_id, effect_id) = self.build_inline_clip_and_effect_nodes(1.0);
        let scroll_clip_id = self.trees.push_clip(CompClipNode {
            parent: base_clip_id,
            transform_id: 0,
            local_rect: [
                screen_pad_box.x0 as f32,
                screen_pad_box.y0 as f32,
                screen_pad_box.x1 as f32,
                screen_pad_box.y1 as f32,
            ],
            radii: sinfo.padding_radii,
            screen_clip: [0.0; 4],
            rounded_box: [0.0; 4],
            rounded_radii: [0.0; 4],
        });

        self.comp_ops.push(CompOp::DrawVectorLayer {
            layer_id,
            local_rect: [0.0, 0.0, f32::from(lw), f32::from(lh)],
            radii: [0.0; 4],
            transform_id,
            clip_id: scroll_clip_id,
            effect_id,
        });

        let cache_hit = self.state.resident_layers.get(&layer_id).is_some_and(|res| {
            res.width == lw
                && res.height == lh
                && res.content_key != 0
                && res.content_key == sinfo.content_key
        });

        self.admitted_vram_bytes += vram;
        if cache_hit {
            if let Some(res) = self.state.resident_layers.get_mut(&layer_id) {
                res.last_used_frame = self.state.frame_index + 1;
                if self.full_invalidate {
                    if let Some(ref stream) = res.recorded {
                        self.recorded_layers.insert(layer_id, Arc::clone(stream));
                    }
                }
            }
            self.admitted_layers.push((layer_id, lw, lh, vram, false));
            return ElementPaintAction::SkipPromotedLayer;
        }

        self.admitted_layers.push((layer_id, lw, lh, vram, true));
        self.state.resident_layers.insert(
            layer_id,
            ResidentVectorLayer {
                local_origin: Vec2::ZERO,
                width: lw,
                height: lh,
                vram_bytes: vram,
                content_key: sinfo.content_key,
                recorded: None,
                last_used_frame: self.state.frame_index + 1,
            },
        );
        self.recording_layer = Some(RecordingLayerTarget {
            layer_id,
            builder: StreamBuilder::new(),
            scopes: Vec::new(),
            bounds_rect: Rect::new(0.0, 0.0, f64::from(lw), f64::from(lh)),
        });
        ElementPaintAction::RecordPromotedLayer {
            layer_origin: Vec2::ZERO,
            layer_size: (lw_u32, lh_u32),
        }
    }

    fn end_scroll_content_compositor(&mut self, node_id: u64, was_promoted: bool) {
        if was_promoted {
            let layer_id = node_id ^ SCROLL_CONTENT_LAYER_TAG;
            if let Some(rl) = self.recording_layer.take() {
                debug_assert_eq!(rl.layer_id, layer_id);
                let finished = Arc::new(rl.builder.seal_closing_open_scopes(&rl.scopes));
                if let Some(res) = self.state.resident_layers.get_mut(&layer_id) {
                    res.recorded = Some(Arc::clone(&finished));
                }
                self.recorded_layers.insert(layer_id, finished);
            }
        }
    }

    #[inline]
    fn get_cached_base_visual_key(
        &self,
        node_id: u64,
        paint_version: u64,
        layout_sig: u64,
    ) -> Option<u64> {
        if !self.enable_subtree_cache {
            return None;
        }
        self.state
            .node_base_visual_keys
            .get(&node_id)
            .and_then(|&(pv, lsig, key)| {
                if pv == paint_version && lsig == layout_sig {
                    Some(key)
                } else {
                    None
                }
            })
    }

    #[inline]
    fn put_cached_base_visual_key(
        &mut self,
        node_id: u64,
        paint_version: u64,
        layout_sig: u64,
        key: u64,
    ) {
        if !self.enable_subtree_cache {
            return;
        }
        if self.state.node_base_visual_keys.len() >= 8192
            && !self.state.node_base_visual_keys.contains_key(&node_id)
        {
            self.state.node_base_visual_keys.clear();
        }
        self.state
            .node_base_visual_keys
            .insert(node_id, (paint_version, layout_sig, key));
    }

    #[inline]
    fn get_cached_style_visual_hash(&self, node_id: u64, style_ptrs: [usize; 7]) -> Option<u64> {
        if !self.enable_subtree_cache {
            return None;
        }
        self.state
            .node_style_visual_hashes
            .get(&node_id)
            .and_then(|&(ptrs, hash)| if ptrs == style_ptrs { Some(hash) } else { None })
    }

    #[inline]
    fn put_cached_style_visual_hash(&mut self, node_id: u64, style_ptrs: [usize; 7], hash: u64) {
        if !self.enable_subtree_cache {
            return;
        }
        if self.state.node_style_visual_hashes.len() >= 8192
            && !self.state.node_style_visual_hashes.contains_key(&node_id)
        {
            self.state.node_style_visual_hashes.clear();
        }
        self.state
            .node_style_visual_hashes
            .insert(node_id, (style_ptrs, hash));
    }

    #[inline]
    fn get_cached_subtree_content_meta(
        &self,
        node_id: u64,
        children_sig: u64,
    ) -> Option<(u64, bool)> {
        if !self.enable_subtree_cache {
            return None;
        }
        self.state
            .node_subtree_content_meta
            .get(&node_id)
            .and_then(|&(sig, ckey, blocks)| {
                if sig == children_sig {
                    Some((ckey, blocks))
                } else {
                    None
                }
            })
    }

    #[inline]
    fn put_cached_subtree_content_meta(
        &mut self,
        node_id: u64,
        children_sig: u64,
        content_key: u64,
        blocks_promotion: bool,
    ) {
        if !self.enable_subtree_cache {
            return;
        }
        if self.state.node_subtree_content_meta.len() >= 4096
            && !self.state.node_subtree_content_meta.contains_key(&node_id)
        {
            self.state.node_subtree_content_meta.clear();
        }
        self.state
            .node_subtree_content_meta
            .insert(node_id, (children_sig, content_key, blocks_promotion));
    }

    fn record_overlay_scrollbar_compositor(
        &mut self,
        node_id: u64,
        sb_visual_key: u64,
        sb_screen_bbox: Rect,
    ) {
        if self.recording_layer.is_some() {
            return;
        }
        self.scrollbar_events_count = self.scrollbar_events_count.saturating_add(1);
        let cur_slice_id = self.slices.len() as u32;
        self.seen_nodes.push(SeenNodeFrameInfo {
            node_id: node_id ^ SCROLLBAR_DAMAGE_TAG,
            self_visual_key: sb_visual_key,
            local_content_key: 0,
            screen_bbox: sb_screen_bbox,
            owner: NodeOwner::InlineSlice(cur_slice_id),
            transform_bits: [
                1.0_f64.to_bits(),
                0.0_f64.to_bits(),
                0.0_f64.to_bits(),
                1.0_f64.to_bits(),
                0.0_f64.to_bits(),
                0.0_f64.to_bits(),
            ],
            opacity_bits: 1.0_f32.to_bits(),
        });
    }

    fn notify_inline_scroll_fallback(&mut self, node_id: u64, scroll_bits: [u64; 2]) {
        if self.recording_layer.is_some() {
            return;
        }
        if let Some(sn) = self.seen_nodes.iter_mut().rev().find(|s| s.node_id == node_id) {
            fp_mix(&mut sn.self_visual_key, scroll_bits[0]);
            fp_mix(&mut sn.self_visual_key, scroll_bits[1]);
            sn.self_visual_key = sn.self_visual_key.max(1);
        }
    }

    #[inline]
    fn record_inline_damage_node_compositor(
        &mut self,
        node_id: u64,
        self_visual_key: u64,
        screen_ink_bbox: Rect,
        transform_bits: [u64; 6],
        opacity_bits: u32,
    ) {
        if self.recording_layer.is_some() {
            return;
        }
        let cur_slice_id = self.slices.len() as u32;
        self.seen_nodes.push(SeenNodeFrameInfo {
            node_id,
            self_visual_key,
            local_content_key: 0,
            screen_bbox: screen_ink_bbox,
            owner: NodeOwner::InlineSlice(cur_slice_id),
            transform_bits,
            opacity_bits,
        });
    }

    #[inline]
    fn subtree_cache_enabled(&self) -> bool {
        self.enable_subtree_cache
            && self.sub_doc_depth == 0
            && self.recording_layer.is_none()
            && !self.inline_has_non_splittable_scope()
    }

    fn try_replay_subtree_exact(&mut self, probe_key: &SubtreeCacheKey) -> bool {
        if !self.subtree_cache_enabled() {
            return false;
        }
        let cur_opacity_bits = self.current_inline_opacity().to_bits();
        let cur_rounded_clip = self.current_inline_rounded_clip_bits();
        let next_frame_idx = self.state.frame_index.wrapping_add(1).max(1);

        let (
            leading_blur,
            chunk,
            max_filter_pad,
            fast_touch_ids,
            all_seen_nodes,
            images,
            inline_canvas_textures,
        ) = {
            let Some(entry) = self.state.inline_subtree_cache.get(&probe_key.node_id) else {
                return false;
            };
            if entry.could_promote
                || entry.backdrop != self.backdrop
                || entry.inline_opacity_bits != cur_opacity_bits
                || entry.inline_rounded_clip != cur_rounded_clip
                || entry.key.paint_version != probe_key.paint_version
                || entry.key.layout_bits != probe_key.layout_bits
                || entry.key.scroll_bits != probe_key.scroll_bits
                || entry.key.transform_bits != probe_key.transform_bits
                || entry.key.clip_bits != probe_key.clip_bits
            {
                return false;
            }
            let can_fast_touch = !self.full_invalidate
                && entry.last_replayed_frame + 1 == next_frame_idx;
            (
                entry.leading_backdrop_blur.clone(),
                Arc::clone(&entry.chunk),
                entry.max_filter_pad,
                if can_fast_touch {
                    Some((entry.last_replayed_owner, Arc::clone(&entry.seen_node_ids)))
                } else {
                    None
                },
                Arc::clone(&entry.all_seen_nodes),
                Arc::clone(&entry.images),
                Arc::clone(&entry.inline_canvas_textures),
            )
        };

        if let Some(blur_rect) = leading_blur {
            self.insert_decoupled_backdrop_blur_rect(blur_rect);
        }
        let cur_owner = NodeOwner::InlineSlice(self.slices.len() as u32);
        let touched_directly = if let Some((Some(prev_owner), ref ids)) = fast_touch_ids
            && prev_owner == cur_owner
        {
            let mut all_present = true;
            for &nid in ids.iter() {
                if let Some(hist) = self.state.node_history.get_mut(&nid) {
                    hist.last_seen_frame = next_frame_idx;
                    hist.update_freq *= 0.9;
                } else {
                    all_present = false;
                    break;
                }
            }
            all_present
        } else {
            false
        };

        if let Some(entry_mut) = self.state.inline_subtree_cache.get_mut(&probe_key.node_id) {
            entry_mut.last_replayed_frame = next_frame_idx;
            entry_mut.last_replayed_owner = Some(cur_owner);
        }

        self.apply_replayed_comp_subtree(
            (0.0, 0.0),
            None,
            chunk,
            max_filter_pad,
            if touched_directly { &[] } else { &all_seen_nodes },
            &images,
            &inline_canvas_textures,
        );
        true
    }

    fn try_replay_subtree_translated(
        &mut self,
        key: &SubtreeCacheKey,
        checkpoint: usize,
    ) -> bool {
        if !self.subtree_cache_enabled() {
            return false;
        }
        let cur_opacity_bits = self.current_inline_opacity().to_bits();
        let cur_rounded_clip = self.current_inline_rounded_clip_bits();

        let (
            offset,
            leading_blur,
            chunk,
            max_filter_pad,
            all_seen_nodes,
            images,
            inline_canvas_textures,
        ) = {
            let Some(entry) = self.state.inline_subtree_cache.get(&key.node_id) else {
                return false;
            };
            if entry.backdrop != self.backdrop
                || entry.inline_opacity_bits != cur_opacity_bits
                || entry.inline_rounded_clip != cur_rounded_clip
            {
                return false;
            }
            let offset = if entry.key == *key {
                (0.0, 0.0)
            } else {
                let compatible_base = entry.key.paint_version == key.paint_version
                    && entry.key.layout_bits == key.layout_bits
                    && entry.key.scroll_bits == key.scroll_bits
                    && entry.key.transform_bits[0..4] == key.transform_bits[0..4]
                    && entry.leading_backdrop_blur.is_none();
                if !compatible_base {
                    return false;
                }
                let dx = f64::from_bits(key.transform_bits[4])
                    - f64::from_bits(entry.key.transform_bits[4]);
                let dy = f64::from_bits(key.transform_bits[5])
                    - f64::from_bits(entry.key.transform_bits[5]);
                if !dx.is_finite() || !dy.is_finite() {
                    return false;
                }
                let old_clip = Rect::new(
                    f64::from_bits(entry.key.clip_bits[0]),
                    f64::from_bits(entry.key.clip_bits[1]),
                    f64::from_bits(entry.key.clip_bits[2]),
                    f64::from_bits(entry.key.clip_bits[3]),
                );
                let cur_clip = Rect::new(
                    f64::from_bits(key.clip_bits[0]),
                    f64::from_bits(key.clip_bits[1]),
                    f64::from_bits(key.clip_bits[2]),
                    f64::from_bits(key.clip_bits[3]),
                );
                let old_b = Rect::new(
                    f64::from_bits(entry.key.bounds_bits[0]),
                    f64::from_bits(entry.key.bounds_bits[1]),
                    f64::from_bits(entry.key.bounds_bits[2]),
                    f64::from_bits(entry.key.bounds_bits[3]),
                );
                let cur_b = Rect::new(
                    f64::from_bits(key.bounds_bits[0]),
                    f64::from_bits(key.bounds_bits[1]),
                    f64::from_bits(key.bounds_bits[2]),
                    f64::from_bits(key.bounds_bits[3]),
                );
                let old_unclipped = old_b.x0 >= old_clip.x0
                    && old_b.y0 >= old_clip.y0
                    && old_b.x1 <= old_clip.x1
                    && old_b.y1 <= old_clip.y1;
                let cur_unclipped = cur_b.x0 >= cur_clip.x0
                    && cur_b.y0 >= cur_clip.y0
                    && cur_b.x1 <= cur_clip.x1
                    && cur_b.y1 <= cur_clip.y1;
                let bounds_shifted = (old_b.x0 + dx - cur_b.x0).abs() <= 1e-3
                    && (old_b.y0 + dy - cur_b.y0).abs() <= 1e-3
                    && (old_b.x1 + dx - cur_b.x1).abs() <= 1e-3
                    && (old_b.y1 + dy - cur_b.y1).abs() <= 1e-3;
                if !(old_unclipped && cur_unclipped && bounds_shifted) {
                    return false;
                }
                (dx, dy)
            };
            (
                offset,
                entry.leading_backdrop_blur.clone(),
                Arc::clone(&entry.chunk),
                entry.max_filter_pad,
                Arc::clone(&entry.all_seen_nodes),
                Arc::clone(&entry.images),
                Arc::clone(&entry.inline_canvas_textures),
            )
        };

        if let Some(cp) = self.subtree_checkpoints.pop() {
            debug_assert_eq!(self.subtree_checkpoints.len(), checkpoint);
            self.seen_nodes.truncate(cp.seen_nodes_len);
        }

        self.apply_replayed_comp_subtree(
            offset,
            leading_blur,
            chunk,
            max_filter_pad,
            &all_seen_nodes,
            &images,
            &inline_canvas_textures,
        );
        true
    }

    fn begin_subtree(&mut self) -> usize {
        let idx = self.subtree_checkpoints.len();
        self.subtree_checkpoints.push(CompSubtreeCheckpoint {
            slice_count: self.slices.len(),
            was_opened_with_scopes: self.cur_slice_opened_with_scopes,
            inline_scopes_len: self.inline_scopes.len(),
            admitted_layers_len: self.admitted_layers.len(),
            demoted_before: self.demoted_count,
            cur_slice_ops_len: self.cur_slice.stream.ops.len(),
            cur_slice_glyphs_len: self.cur_slice.stream.glyphs.len(),
            cur_slice_coords_len: self.cur_slice.stream.norm_coords.len(),
            cur_slice_open_pushes_len: self.cur_slice.open_push_indices.len(),
            seen_nodes_len: self.seen_nodes.len(),
            bitmaps_len: self.bitmaps.len(),
            canvases_len: self.inline_canvas_textures.len(),
            emitted_blurs_len: self.emitted_blurs_log.len(),
            scrollbar_events_len: self.scrollbar_events_count,
            promoted_canvases_len: self.promoted_canvases_count,
            had_vello_backdrop: self.has_vello_backdrop_filter,
            inline_opacity_bits: self.current_inline_opacity().to_bits(),
            inline_rounded_clip: self.current_inline_rounded_clip_bits(),
        });
        idx
    }

    #[inline]
    fn cancel_subtree(&mut self, checkpoint: usize) {
        if self.subtree_checkpoints.len() > checkpoint {
            self.subtree_checkpoints.truncate(checkpoint);
        }
    }

    fn end_subtree(&mut self, checkpoint: usize, key: SubtreeCacheKey) {
        let Some(cp) = self.subtree_checkpoints.pop() else {
            return;
        };
        debug_assert_eq!(self.subtree_checkpoints.len(), checkpoint);
        if !self.enable_subtree_cache
            || self.recording_layer.is_some()
            || self.has_vello_backdrop_filter
            || cp.had_vello_backdrop
            || self.admitted_layers.len() != cp.admitted_layers_len
            || self.promoted_canvases_count != cp.promoted_canvases_len
            || self.scrollbar_events_count != cp.scrollbar_events_len
            || self.inline_scopes.len() != cp.inline_scopes_len
        {
            self.state.inline_subtree_cache.remove(&key.node_id);
            return;
        }

        // Adaptive high-churn skip for containers whose `paint_version` changes on >= 2
        // consecutive frames (e.g. `<body>` or active counter wrappers).
        let skip_store = if let Some(entry) = self.state.inline_subtree_churn.get_mut(&key.node_id) {
            if entry.0 != key.paint_version {
                entry.0 = key.paint_version;
                entry.1 = entry.1.saturating_add(1);
                entry.1 >= 2
            } else {
                entry.1 = 0;
                false
            }
        } else {
            self.state.inline_subtree_churn.insert(key.node_id, (key.paint_version, 0));
            false
        };
        if skip_store {
            self.state.inline_subtree_cache.remove(&key.node_id);
            return;
        }

        let blurs = &self.emitted_blurs_log[cp.emitted_blurs_len..];
        if blurs.len() > 1 {
            self.state.inline_subtree_cache.remove(&key.node_id);
            return;
        }

        let (leading_backdrop_blur, ops_start, glyphs_start, coords_start, expected_open_pushes) =
            if let Some(blur_rec) = blurs.first() {
                if blur_rec.slices_before != cp.slice_count
                    || blur_rec.ops_before != cp.cur_slice_ops_len
                    || self.slices.len() != blur_rec.slices_after
                {
                    self.state.inline_subtree_cache.remove(&key.node_id);
                    return;
                }
                if blur_rec.slices_after == cp.slice_count {
                    let (os, exp) = if cp.was_opened_with_scopes {
                        (cp.cur_slice_ops_len, cp.cur_slice_open_pushes_len)
                    } else if self.cur_slice_opened_with_scopes {
                        (cp.inline_scopes_len, cp.inline_scopes_len)
                    } else {
                        (self.cur_slice.stream.ops.len(), 0)
                    };
                    (
                        Some(blur_rec.rect.clone()),
                        os,
                        cp.cur_slice_glyphs_len,
                        cp.cur_slice_coords_len,
                        exp,
                    )
                } else if blur_rec.slices_after == cp.slice_count + 1 {
                    let (os, exp) = if self.cur_slice_opened_with_scopes {
                        (cp.inline_scopes_len, cp.inline_scopes_len)
                    } else {
                        (self.cur_slice.stream.ops.len(), 0)
                    };
                    (Some(blur_rec.rect.clone()), os, 0, 0, exp)
                } else {
                    self.state.inline_subtree_cache.remove(&key.node_id);
                    return;
                }
            } else {
                if self.slices.len() != cp.slice_count {
                    self.state.inline_subtree_cache.remove(&key.node_id);
                    return;
                }
                let (os, exp) = if cp.was_opened_with_scopes {
                    (cp.cur_slice_ops_len, cp.cur_slice_open_pushes_len)
                } else if self.cur_slice_opened_with_scopes {
                    (cp.inline_scopes_len, cp.inline_scopes_len)
                } else {
                    (self.cur_slice.stream.ops.len(), 0)
                };
                (
                    None,
                    os,
                    cp.cur_slice_glyphs_len,
                    cp.cur_slice_coords_len,
                    exp,
                )
            };

        let cur_ops_total = self.cur_slice.stream.ops.len();
        if ops_start > cur_ops_total
            || self.cur_slice.open_push_indices.len() != expected_open_pushes
            || glyphs_start > self.cur_slice.stream.glyphs.len()
            || coords_start > self.cur_slice.stream.norm_coords.len()
        {
            self.state.inline_subtree_cache.remove(&key.node_id);
            return;
        }

        // Validate structural balance in-place before draining into an O(1) `Arc<RecordedStream>` chunk.
        let base_op = ops_start as u32;
        let rel_len = (cur_ops_total - ops_start) as u32;
        let base_glyph = glyphs_start as u32;
        let base_coord = coords_start as u32;
        for bop in &self.cur_slice.stream.ops[ops_start..] {
            match &bop.kind {
                BoundedOpKind::Op(
                    UiDisplayOp::PushLayer { .. }
                    | UiDisplayOp::PushClip { .. }
                    | UiDisplayOp::PopLayer
                    | UiDisplayOp::PopClip,
                ) => {
                    if bop.pop_idx < base_op || (bop.pop_idx - base_op) >= rel_len {
                        self.state.inline_subtree_cache.remove(&key.node_id);
                        return;
                    }
                }
                BoundedOpKind::Op(UiDisplayOp::DrawGlyphs {
                    coords_start: cs,
                    glyphs_start: gs,
                    ..
                }) => {
                    if *cs < base_coord || *gs < base_glyph {
                        self.state.inline_subtree_cache.remove(&key.node_id);
                        return;
                    }
                }
                _ => {}
            }
        }

        let mut chunk_ops: Vec<BoundedOp> = self.cur_slice.stream.ops.drain(ops_start..).collect();
        let chunk_glyphs: Vec<glifo::Glyph> =
            self.cur_slice.stream.glyphs.drain(glyphs_start..).collect();
        let chunk_coords: Vec<NormalizedCoord> = self
            .cur_slice
            .stream
            .norm_coords
            .drain(coords_start..)
            .collect();

        let mut subtree_bounds: Option<Rect> = None;
        let mut max_filter_pad = 0u16;
        let mut chunk_fp = 0xCBF29CE484222325u64;
        for (rel_idx, nb) in chunk_ops.iter_mut().enumerate() {
            match &mut nb.kind {
                BoundedOpKind::Op(UiDisplayOp::PushLayer { .. } | UiDisplayOp::PushClip { .. }) => {
                    nb.pop_idx -= base_op;
                    let mut fp = 0x9E3779B97F4A7C15u64;
                    fp_mix(&mut fp, rel_idx as u64);
                    nb.op_fp = fp;
                    fp_mix(&mut chunk_fp, nb.op_fp);
                    fp_rect(&mut chunk_fp, nb.bbox);
                }
                BoundedOpKind::Op(UiDisplayOp::PopLayer | UiDisplayOp::PopClip) => {
                    nb.pop_idx -= base_op;
                    fp_mix(&mut chunk_fp, nb.op_fp);
                }
                BoundedOpKind::Op(other) => {
                    if let UiDisplayOp::DrawGlyphs {
                        coords_start: cs,
                        glyphs_start: gs,
                        ..
                    } = other
                    {
                        *cs -= base_coord;
                        *gs -= base_glyph;
                    }
                    fp_mix(&mut chunk_fp, nb.op_fp);
                    fp_rect(&mut chunk_fp, nb.bbox);
                }
                BoundedOpKind::Subtree { .. } => {
                    fp_mix(&mut chunk_fp, nb.op_fp);
                    fp_rect(&mut chunk_fp, nb.bbox);
                }
            }
            max_filter_pad = max_filter_pad.max(nb.filter_pad);
            if nb.bbox.width() > 0.0 && nb.bbox.height() > 0.0 {
                subtree_bounds = Some(match subtree_bounds {
                    Some(prev) => prev.union(nb.bbox),
                    None => nb.bbox,
                });
            }
        }

        let chunk = Arc::new(RecordedStream {
            ops: chunk_ops,
            glyphs: chunk_glyphs,
            norm_coords: chunk_coords,
            total_bounds: subtree_bounds,
            stream_fp: chunk_fp.max(1),
        });
        if let Some(sb) = subtree_bounds {
            self.cur_slice.stream.ops.push(BoundedOp {
                kind: BoundedOpKind::Subtree {
                    stream: Arc::clone(&chunk),
                    offset: (0.0, 0.0),
                },
                bbox: sb,
                pop_idx: 0,
                op_fp: chunk.stream_fp,
                filter_pad: max_filter_pad,
            });
        }

        let seen_slice = &self.seen_nodes[cp.seen_nodes_len..];
        let seen_node_ids: Arc<[u64]> =
            Arc::from(seen_slice.iter().map(|s| s.node_id).collect::<Vec<u64>>());
        let all_seen_nodes: Arc<[SeenNodeFrameInfo]> = Arc::from(seen_slice);
        let images_vec: Vec<(u32, u64, u32, u32)> = self.bitmaps[cp.bitmaps_len..]
            .iter()
            .map(|im| (im.id, im.blob_id, im.width, im.height))
            .collect();
        let inline_canvas_textures: Arc<[u32]> =
            Arc::from(&self.inline_canvas_textures[cp.canvases_len..]);
        let could_promote = self.demoted_count != cp.demoted_before;
        let rec_frame = self.state.frame_index.wrapping_add(1).max(1);
        let rec_owner = NodeOwner::InlineSlice(self.slices.len() as u32);

        if self.state.inline_subtree_cache.len() >= 2048
            && !self.state.inline_subtree_cache.contains_key(&key.node_id)
        {
            self.state.inline_subtree_cache.clear();
        }
        self.state.inline_subtree_cache.insert(
            key.node_id,
            CachedCompSubtree {
                key,
                could_promote,
                backdrop: self.backdrop,
                inline_opacity_bits: cp.inline_opacity_bits,
                inline_rounded_clip: cp.inline_rounded_clip,
                leading_backdrop_blur,
                chunk,
                max_filter_pad,
                all_seen_nodes,
                seen_node_ids,
                last_replayed_frame: rec_frame,
                last_replayed_owner: Some(rec_owner),
                images: Arc::from(images_vec),
                inline_canvas_textures,
            },
        );
    }
}

impl PaintScene for LayeredCompositorRecorder<'_> {
    fn reset(&mut self) {}

    fn push_layer(
        &mut self,
        fill: Fill,
        blend: impl Into<BlendMode>,
        alpha: f32,
        transform: Affine,
        clip: &impl Shape,
        filter: Option<Arc<Filter>>,
        backdrop_filter: Option<Arc<Filter>>,
    ) {
        let blend: BlendMode = blend.into();
        let decoupled = backdrop_filter.as_deref().is_some_and(|bf| {
            self.try_decouple_l3_backdrop_blur(blend, alpha, transform, clip, &filter, bf)
        });

        let clip_bbox_screen = transform_bbox(transform, clip.bounding_box());
        let rounded = extract_axis_aligned_rounded_rect(clip).and_then(|(lr, lrad)| {
            if lrad.iter().any(|&r| r > 0.25) {
                transform_axis_aligned_rect(transform, lr).map(|(sr, sc)| {
                    (
                        sr,
                        [
                            lrad[0] * sc,
                            lrad[1] * sc,
                            lrad[2] * sc,
                            lrad[3] * sc,
                        ],
                    )
                })
            } else {
                None
            }
        });
        let recorded_clip = RecordedShape::from_shape(clip);

        if decoupled {
            if let Some(ref mut rl) = self.recording_layer {
                let prev_clip = rl
                    .scopes
                    .last()
                    .and_then(|s| s.clip_rect)
                    .unwrap_or(rl.bounds_rect);
                let scope = ActiveScope {
                    kind: if alpha < 1.0 {
                        OpenScopeKind::Layer {
                            fill,
                            blend,
                            alpha,
                            transform,
                            clip: recorded_clip,
                            filter: None,
                            backdrop: None,
                        }
                    } else {
                        OpenScopeKind::Clip {
                            fill,
                            transform,
                            clip: recorded_clip,
                        }
                    },
                    clip_rect: Some(prev_clip.intersect(clip_bbox_screen)),
                    rounded,
                    opacity_mul: alpha,
                    filter_pad: 0,
                    non_splittable: false,
                };
                rl.builder.push_scope(&scope);
                rl.scopes.push(scope);
            } else {
                let prev_clip = self.current_inline_ancestor_clip();
                let scope = ActiveScope {
                    kind: if alpha < 1.0 {
                        OpenScopeKind::Layer {
                            fill,
                            blend,
                            alpha,
                            transform,
                            clip: recorded_clip,
                            filter: None,
                            backdrop: None,
                        }
                    } else {
                        OpenScopeKind::Clip {
                            fill,
                            transform,
                            clip: recorded_clip,
                        }
                    },
                    clip_rect: Some(prev_clip.intersect(clip_bbox_screen)),
                    rounded,
                    opacity_mul: alpha,
                    filter_pad: 0,
                    non_splittable: false,
                };
                if self.cur_slice_opened_with_scopes {
                    self.cur_slice.push_scope(&scope);
                }
                self.inline_scopes.push(scope);
            }
            return;
        }

        let vello_filter = filter
            .as_deref()
            .and_then(|f| convert_filter(f).ok().flatten());
        let vello_backdrop = if self.backdrop {
            backdrop_filter
                .as_deref()
                .and_then(|bf| convert_filter(bf).ok().flatten())
        } else {
            None
        };
        if vello_backdrop.is_some() {
            self.has_vello_backdrop_filter = true;
        }
        let filter_pad = filter
            .as_deref()
            .map_or(0, anyrender_filter_expansion_px);
        let non_splittable =
            blend != BlendMode::default() || vello_filter.is_some() || vello_backdrop.is_some();

        if let Some(ref mut rl) = self.recording_layer {
            let prev_clip = rl
                .scopes
                .last()
                .and_then(|s| s.clip_rect)
                .unwrap_or(rl.bounds_rect);
            let exp_clip = if filter_pad > 0 {
                let p = f64::from(filter_pad);
                prev_clip.intersect(clip_bbox_screen.inflate(p, p))
            } else {
                prev_clip.intersect(clip_bbox_screen)
            };
            let scope = ActiveScope {
                kind: OpenScopeKind::Layer {
                    fill,
                    blend,
                    alpha,
                    transform,
                    clip: recorded_clip,
                    filter: vello_filter,
                    backdrop: vello_backdrop,
                },
                clip_rect: Some(exp_clip),
                rounded,
                opacity_mul: alpha,
                filter_pad,
                non_splittable,
            };
            rl.builder.push_scope(&scope);
            rl.scopes.push(scope);
        } else {
            let prev_clip = self.current_inline_ancestor_clip();
            let exp_clip = if filter_pad > 0 {
                let p = f64::from(filter_pad);
                prev_clip.intersect(clip_bbox_screen.inflate(p, p))
            } else {
                prev_clip.intersect(clip_bbox_screen)
            };
            let scope = ActiveScope {
                kind: OpenScopeKind::Layer {
                    fill,
                    blend,
                    alpha,
                    transform,
                    clip: recorded_clip,
                    filter: vello_filter,
                    backdrop: vello_backdrop,
                },
                clip_rect: Some(exp_clip),
                rounded,
                opacity_mul: alpha,
                filter_pad,
                non_splittable,
            };
            if self.cur_slice_opened_with_scopes {
                self.cur_slice.push_scope(&scope);
            }
            self.inline_scopes.push(scope);
        }
    }

    fn push_clip_layer(&mut self, fill: Fill, transform: Affine, clip: &impl Shape) {
        let clip_bbox = extract_axis_aligned_clip_rect(transform, clip)
            .unwrap_or_else(|| transform_bbox(transform, clip.bounding_box()));
        let rounded = extract_axis_aligned_rounded_rect(clip).and_then(|(lr, lrad)| {
            if lrad.iter().any(|&r| r > 0.25) {
                transform_axis_aligned_rect(transform, lr).map(|(sr, sc)| {
                    (
                        sr,
                        [
                            lrad[0] * sc,
                            lrad[1] * sc,
                            lrad[2] * sc,
                            lrad[3] * sc,
                        ],
                    )
                })
            } else {
                None
            }
        });
        let recorded_clip = RecordedShape::from_shape(clip);

        if let Some(ref mut rl) = self.recording_layer {
            let prev_clip = rl
                .scopes
                .last()
                .and_then(|s| s.clip_rect)
                .unwrap_or(rl.bounds_rect);
            let scope = ActiveScope {
                kind: OpenScopeKind::Clip {
                    fill,
                    transform,
                    clip: recorded_clip,
                },
                clip_rect: Some(prev_clip.intersect(clip_bbox)),
                rounded,
                opacity_mul: 1.0,
                filter_pad: 0,
                non_splittable: false,
            };
            rl.builder.push_scope(&scope);
            rl.scopes.push(scope);
        } else {
            let prev_clip = self.current_inline_ancestor_clip();
            let scope = ActiveScope {
                kind: OpenScopeKind::Clip {
                    fill,
                    transform,
                    clip: recorded_clip,
                },
                clip_rect: Some(prev_clip.intersect(clip_bbox)),
                rounded,
                opacity_mul: 1.0,
                filter_pad: 0,
                non_splittable: false,
            };
            if self.cur_slice_opened_with_scopes {
                self.cur_slice.push_scope(&scope);
            }
            self.inline_scopes.push(scope);
        }
    }

    fn pop_layer(&mut self) {
        if let Some(ref mut rl) = self.recording_layer {
            if let Some(popped) = rl.scopes.pop() {
                rl.builder
                    .pop_scope(matches!(popped.kind, OpenScopeKind::Layer { .. }));
            }
        } else if let Some(popped) = self.inline_scopes.pop() {
            if self.cur_slice_opened_with_scopes {
                self.cur_slice
                    .pop_scope(matches!(popped.kind, OpenScopeKind::Layer { .. }));
            }
        }
    }

    fn stroke<'b>(
        &mut self,
        style: &Stroke,
        transform: Affine,
        paint: impl Into<PaintRef<'b>>,
        brush_transform: Option<Affine>,
        shape: &impl Shape,
    ) {
        let p = paint.into();
        if !paint_ref_is_visible(&p) || style.width <= 0.0 {
            return;
        }
        let pad = 0.5 * style.width + 1.5;
        let raw_bbox = transform_bbox(transform, shape.bounding_box().inflate(pad, pad));
        let (clip_bounds, active_pad) = self.current_active_bounds_and_pad();
        let vis = raw_bbox.intersect(clip_bounds);
        if vis.width() <= 0.0 || vis.height() <= 0.0 {
            return;
        }
        let mut op_fp = 0x04u64;
        fp_mix(&mut op_fp, style.width.to_bits());
        fp_affine(&mut op_fp, transform);
        fp_paint_ref(&mut op_fp, &p);
        if let Some(bt) = brush_transform {
            fp_affine(&mut op_fp, bt);
        }
        fp_rect(&mut op_fp, shape.bounding_box());

        let paint_ty = self.resolve_paint(p);
        let rec_shape = RecordedShape::from_shape(shape);
        let op = UiDisplayOp::Stroke {
            style: style.clone(),
            transform,
            paint: paint_ty,
            brush_transform,
            shape: rec_shape,
        };
        if let Some(ref mut rl) = self.recording_layer {
            rl.builder.push_draw(op, vis, op_fp, active_pad);
        } else {
            self.ensure_cur_slice_scopes_open();
            self.cur_slice.push_draw(op, vis, op_fp, active_pad);
        }
    }

    fn fill<'b>(
        &mut self,
        fill: Fill,
        transform: Affine,
        paint: impl Into<PaintRef<'b>>,
        brush_transform: Option<Affine>,
        shape: &impl Shape,
    ) {
        let p = paint.into();
        // L3 Single-Authority Z-Order Promoted `<canvas>`: intercept `Paint::Custom(CanvasTexture)`
        // and emit `CompOp::DrawPromotedCanvas` directly at its exact CSS Stacking Context Z-order!
        if self.recording_layer.is_none() && !self.inline_has_non_splittable_scope() {
            if let Paint::Custom(ref custom) = p {
                if let Some(canvas_tex) = custom.downcast_ref::<blitz_paint::CanvasTexture>() {
                    let shape_bbox = shape.bounding_box();
                    let screen_est = transform_bbox(transform, shape_bbox);
                    let clip_bounds = self.current_inline_ancestor_clip();
                    let vis = screen_est.intersect(clip_bounds);
                    if vis.width() > 0.0 && vis.height() > 0.0 {
                        self.seal_current_tile_slice();
                        let coeffs = transform.as_coeffs();
                        let transform_id = self.trees.push_transform(CompTransformNode {
                            parent: 0,
                            dom_node_id: 0,
                            scroll_id: 0,
                            local: [
                                coeffs[0] as f32,
                                coeffs[1] as f32,
                                coeffs[2] as f32,
                                coeffs[3] as f32,
                                coeffs[4] as f32,
                                coeffs[5] as f32,
                            ],
                            pre_translate: [0.0, 0.0],
                            post_translate: [0.0, 0.0],
                            world: CompTransformNode::IDENTITY,
                        });
                        let (clip_id, effect_id) = self.build_inline_clip_and_effect_nodes(1.0);
                        self.promoted_canvases_count = self.promoted_canvases_count.saturating_add(1);
                        self.comp_ops.push(CompOp::DrawPromotedCanvas {
                            tagged_tex_id: canvas_tex.id as u32,
                            local_rect: [
                                shape_bbox.x0 as f32,
                                shape_bbox.y0 as f32,
                                shape_bbox.x1 as f32,
                                shape_bbox.y1 as f32,
                            ],
                            radii: [0.0; 4],
                            transform_id,
                            clip_id,
                            effect_id,
                            straight_alpha: false,
                        });
                    }
                    return;
                }
            }
        }

        if !paint_ref_is_visible(&p) {
            return;
        }
        let shape_bbox = shape.bounding_box();
        let raw_bbox = transform_bbox(transform, shape_bbox.inflate(1.5, 1.5));
        let (clip_bounds, active_pad) = self.current_active_bounds_and_pad();
        let vis = raw_bbox.intersect(clip_bounds);
        if vis.width() <= 0.0 || vis.height() <= 0.0 {
            return;
        }

        let mut op_fp = 0x05u64;
        fp_affine(&mut op_fp, transform);
        fp_paint_ref(&mut op_fp, &p);
        if let Some(bt) = brush_transform {
            fp_affine(&mut op_fp, bt);
        }
        fp_rect(&mut op_fp, shape_bbox);

        let paint_ty = self.resolve_paint(p);
        let rec_shape = RecordedShape::from_shape(shape);
        let op = UiDisplayOp::Fill {
            fill,
            transform,
            paint: paint_ty,
            brush_transform,
            shape: rec_shape,
        };
        if let Some(ref mut rl) = self.recording_layer {
            rl.builder.push_draw(op, vis, op_fp, active_pad);
        } else {
            self.ensure_cur_slice_scopes_open();
            self.cur_slice.push_draw(op, vis, op_fp, active_pad);
        }
    }

    fn draw_glyphs<'b, 's: 'b>(
        &'b mut self,
        font: &'b FontData,
        font_size: f32,
        hint: bool,
        normalized_coords: &'b [NormalizedCoord],
        embolden: Vec2,
        style: impl Into<StyleRef<'b>>,
        paint: impl Into<PaintRef<'b>>,
        brush_alpha: f32,
        transform: Affine,
        glyph_transform: Option<Affine>,
        glyphs: impl Iterator<Item = Glyph> + Clone,
    ) {
        let p = paint.into();
        if brush_alpha <= 0.0 || !paint_ref_is_visible(&p) {
            return;
        }
        let mut op_fp = 0x06u64;
        fp_mix(&mut op_fp, font.data.id());
        fp_mix(&mut op_fp, u64::from(font_size.to_bits()));
        fp_mix(&mut op_fp, u64::from(brush_alpha.to_bits()));
        fp_affine(&mut op_fp, transform);
        fp_paint_ref(&mut op_fp, &p);
        if let Some(gt) = glyph_transform {
            fp_affine(&mut op_fp, gt);
        }

        let font_f64 = f64::from(font_size).max(1.0);
        let mut gx0 = f64::INFINITY;
        let mut gy0 = f64::INFINITY;
        let mut gx1 = f64::NEG_INFINITY;
        let mut gy1 = f64::NEG_INFINITY;
        let mut temp_glyphs = Vec::new();
        for g in glyphs {
            fp_mix(&mut op_fp, u64::from(g.id));
            fp_mix(
                &mut op_fp,
                (u64::from(g.x.to_bits()) << 32) | u64::from(g.y.to_bits()),
            );
            let gx = f64::from(g.x);
            let gy = f64::from(g.y);
            gx0 = gx0.min(gx - 2.0);
            gy0 = gy0.min(gy - font_f64 * 1.3 - 2.0);
            gx1 = gx1.max(gx + font_f64 * 1.3 + 2.0);
            gy1 = gy1.max(gy + font_f64 * 0.55 + 2.0);
            temp_glyphs.push(glifo::Glyph {
                id: g.id,
                x: g.x,
                y: g.y,
            });
        }
        if temp_glyphs.is_empty() || !gx0.is_finite() {
            return;
        }
        let style_ref: StyleRef<'b> = style.into();
        let stroke_pad = match style_ref {
            StyleRef::Fill(_) => 0.0,
            StyleRef::Stroke(st) => 0.5 * st.width,
        };
        let glyph_xf = transform * glyph_transform.unwrap_or(Affine::IDENTITY);
        let raw_bbox = transform_bbox(
            glyph_xf,
            Rect::new(gx0, gy0, gx1, gy1).inflate(stroke_pad, stroke_pad),
        );
        let (clip_bounds, active_pad) = self.current_active_bounds_and_pad();
        let vis = raw_bbox.intersect(clip_bounds);
        if vis.width() <= 0.0 || vis.height() <= 0.0 {
            return;
        }

        let paint_ty = self.resolve_paint(p);
        let rec_style = match style_ref {
            StyleRef::Fill(f) => RecordedGlyphStyle::Fill(f),
            StyleRef::Stroke(s) => RecordedGlyphStyle::Stroke(s.clone()),
        };

        if let Some(ref mut rl) = self.recording_layer {
            let g_start = rl.builder.stream.glyphs.len() as u32;
            rl.builder.stream.glyphs.extend(temp_glyphs);
            let g_len = (rl.builder.stream.glyphs.len() as u32) - g_start;
            let c_start = rl.builder.stream.norm_coords.len() as u32;
            rl.builder
                .stream
                .norm_coords
                .extend_from_slice(normalized_coords);
            let c_len = (rl.builder.stream.norm_coords.len() as u32) - c_start;
            rl.builder.push_draw(
                UiDisplayOp::DrawGlyphs {
                    font: font.clone(),
                    font_size,
                    hint,
                    coords_start: c_start,
                    coords_len: c_len,
                    embolden: Point::new(embolden.x, embolden.y).to_vec2(),
                    style: rec_style,
                    paint: paint_ty,
                    brush_alpha,
                    transform,
                    glyph_transform,
                    glyphs_start: g_start,
                    glyphs_len: g_len,
                },
                vis,
                op_fp,
                active_pad,
            );
        } else {
            self.ensure_cur_slice_scopes_open();
            let g_start = self.cur_slice.stream.glyphs.len() as u32;
            self.cur_slice.stream.glyphs.extend(temp_glyphs);
            let g_len = (self.cur_slice.stream.glyphs.len() as u32) - g_start;
            let c_start = self.cur_slice.stream.norm_coords.len() as u32;
            self.cur_slice
                .stream
                .norm_coords
                .extend_from_slice(normalized_coords);
            let c_len = (self.cur_slice.stream.norm_coords.len() as u32) - c_start;
            self.cur_slice.push_draw(
                UiDisplayOp::DrawGlyphs {
                    font: font.clone(),
                    font_size,
                    hint,
                    coords_start: c_start,
                    coords_len: c_len,
                    embolden: Point::new(embolden.x, embolden.y).to_vec2(),
                    style: rec_style,
                    paint: paint_ty,
                    brush_alpha,
                    transform,
                    glyph_transform,
                    glyphs_start: g_start,
                    glyphs_len: g_len,
                },
                vis,
                op_fp,
                active_pad,
            );
        }
    }

    fn draw_box_shadow(
        &mut self,
        transform: Affine,
        rect: Rect,
        color: Color,
        radius: f64,
        std_dev: f64,
    ) {
        if color.components[3] <= 0.0 {
            return;
        }
        let pad = (std_dev.max(0.0) * 3.25) + 2.0;
        let raw_bbox = transform_bbox(transform, rect.inflate(pad, pad));
        let (clip_bounds, active_pad) = self.current_active_bounds_and_pad();
        let vis = raw_bbox.intersect(clip_bounds);
        if vis.width() <= 0.0 || vis.height() <= 0.0 {
            return;
        }

        let mut op_fp = 0x07u64;
        fp_affine(&mut op_fp, transform);
        fp_rect(&mut op_fp, rect);
        for ch in color.components {
            fp_mix(&mut op_fp, u64::from(ch.to_bits()));
        }
        fp_mix(&mut op_fp, radius.to_bits());
        fp_mix(&mut op_fp, std_dev.to_bits());

        let op = UiDisplayOp::BoxShadow {
            transform,
            rect,
            color,
            radius: radius as f32,
            std_dev: std_dev as f32,
        };
        if let Some(ref mut rl) = self.recording_layer {
            rl.builder.push_draw(op, vis, op_fp, active_pad);
        } else {
            self.ensure_cur_slice_scopes_open();
            self.cur_slice.push_draw(op, vis, op_fp, active_pad);
        }
    }
}
