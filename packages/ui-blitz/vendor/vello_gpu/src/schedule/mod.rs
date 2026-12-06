// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! The core scheduler.
//!
//! After recording the render commands provided by the user, we have a DAG-like representation
//! of the scene, with individual nodes that represent a contiguous sequence of batched draws,
//! followed by an optional layer composition. The task of the scheduler is to consume this
//! representation and fixed intermediate texture page dimensions, schedule draw and layer
//! operations in such a way that they can be executed in render passes by the GPU, to achieve the
//! final intended visual result.
//!
//! There are many different ways of finding such a schedule, each with different advantages and
//! disadvantages. Vello GPU's scheduling algorithm has the following core properties:
//!
//! - It always finds a valid schedule for any scene whose individual layers fit within the given
//!   texture page dimensions.
//! - It always chooses a schedule that tries to minimize the number of texture allocations, even
//!   if that means increasing the number of render passes and thus sacrificing performance.
//! - If the _already_ allocated resources are abundant enough, it employs batching to reduce
//!   the number of render passes. However, the schedule is not necessarily the globally most
//!   optimal one in terms of render passes.
//!
//! The above is achieved by following the below three principles.
//!
//! ## Bottom-up layer scheduling
//!
//! The scheduler descends into a child layer before scheduling the part of its parent that
//! composes it. Layer depth determines which intermediate texture group is used: even-depth layers
//! use the even group and odd-depth layers use the odd group. Recorded layer depths start at one,
//! so a simple chain labeled from `L0` can render by ping-ponging between one page from each group:
//!
//! ```text
//! Root surface (not an intermediate layer)
//! └── L0 — depth 1, odd page  — rendered 5th
//!     └── L1 — depth 2, even page — rendered 4th
//!         └── L2 — depth 3, odd page  — rendered 3rd
//!             └── L3 — depth 4, even page — rendered 2nd
//!                 └── L4 — depth 5, odd page  — rendered 1st
//! ```
//!
//! `L4` is rendered first into the odd page. `L3` is then rendered into the even page and composes
//! `L4`, after which the `L4` allocation can be released. `L2` reuses the odd page and composes
//! `L3`; after `L3` is released, `L1` reuses the even page and composes `L2`; and finally `L0`
//! reuses the odd page and composes `L1`. This pattern applies arbitrarily deep chains, with
//! at most two adjacent layer allocations live at once and therefore ensuring minimal memory
//! usage.
//!
//! ## Lazy layer allocation
//!
//! Bottom-up traversal only provides this memory behavior because entering a layer does not
//! immediately allocate its target. The target is allocated lazily when the layer first has draws
//! or a completed child to receive. In the chain above, `L0` through `L3` do not occupy atlas space
//! while the scheduler descends to `L4`. If their targets were allocated eagerly, the outer layers
//! would occupy the even and odd pages before the inner layers could reuse them, defeating the
//! two-page ping-pong scheme.
//!
//! Branching can require more than two live allocations. Consider a parent with two children,
//! where the second child itself has a child:
//!
//! ```text
//! Root surface (not an intermediate layer)
//! └── L0 — depth 1, odd page  — rendered 4th
//!     ├── L1 — depth 2, even page — rendered 1st
//!     └── L2 — depth 2, even page — rendered 3rd
//!         └── L3 — depth 3, odd page  — rendered 2nd
//! ```
//!
//! After `L1` is composed, `L0` has an odd allocation containing that result. This allocation must
//! remain live while `L2` is scheduled. Descending into `L2` then reaches `L3`, which also needs an
//! odd allocation. `L0` and `L3` may share an odd atlas page if both regions fit; otherwise `L3`
//! requires a second odd page. Together with the even page used by `L2`, this means the branch can
//! require three intermediate textures. Lazy allocation minimizes the overlap, but cannot remove
//! allocations whose contents are simultaneously live. However, it should become apparent that,
//! even for complexly nested layer graphs, the number of allocations kept alive at the same time
//! is basically as small as possible and never exceeds the maximum layer depth across the whole
//! scene graph.
//!
//! ## Batching into rounds
//!
//! Memory minimization does not imply one layer per render pass. Intermediate textures are atlases,
//! so independent layers can occupy different regions of the same page. The scheduler places work
//! at the earliest round and stage allowed by its dependencies. Operations can batch into the same
//! round when they require the same even and odd pages and their stages are compatible; otherwise
//! scheduling advances until the dependency is satisfied or the required page pair can be bound.
//! The scheduler does **not** allocate additional pages merely to improve batching, ensuring that
//! the memory minimization property is upheld.
//!
//! This process is monotonic and conservative: given that our cursor is currently at some base
//! round, we **never** attempt to backtrack to find a spot for a layer allocation in a previous
//! round, in an attempt to minimize the number of render passes. This is accepted as a downside of
//! the current algorithm in the interest of keeping the already non-trivial logic as simple as
//! possible. The concrete contents and texture bindings of a round are described in the [`round`]
//! module.
//!
//! For example, consider a single 30x30 texture page. We first allocate a 5x5 region in round 0,
//! followed by a 30x30 region that must wait until the first allocation is released and therefore
//! advances the cursor to round 1. If we then request another 5x5 region, the scheduler does not
//! reconsider round 0, even if that region could have fit beside the first 5x5 allocation.
//!
//! ## Filter and blend layers
//!
//! A filter layer follows the same bottom-up scheduling and lazy allocation process as a regular
//! layer. Its allocation covers the filter's expanded bounds. Once the layer contents have been
//! rendered, the scheduler allocates an equally sized temporary region from the opposite texture
//! group. Filter passes alternate their source and destination between these two regions, and the
//! pass plan ensures that the final result is left in the layer's allocation. The temporary region
//! is then cleared and released. Filters that must preserve the unfiltered pixels, such as drop
//! shadows, additionally use the shared scratch texture. The layer is not made available to its
//! parent until filtering is complete.
//!
//! Default source-over composition does not require a separate blend pass. Instead, the parent
//! draw samples the completed child layer directly. Non-default blending must read both the child
//! and the existing parent contents, so it waits until both are ready and is placed in the next
//! compatible blend stage. The round must bind the pages containing both layers. The backend writes
//! the blended result to the shared scratch texture and copies it back into the parent, after which
//! the child can be cleared and released. When a non-default blend targets the root, the root is
//! first rendered into an intermediate layer because the user-provided target cannot be sampled
//! directly. The remaining process is the same as for any other non-default blend.

mod allocate;
mod cursor;
pub(crate) mod execute;
pub(crate) mod round;
#[cfg(test)]
mod schedule_tests;
#[cfg(test)]
mod test_support;

use self::allocate::{Atlases, LayerAllocationRequest};
use self::cursor::Cursor;
pub(crate) use self::execute::{Backend, execute};
use self::round::{
    BlendOp, FilterOp, FilterTextureRegions, Round, RoundStage, Rounds, SchedulePoint,
};
use crate::draw::{Draw, DrawBuffers, DrawBuilder, DrawState, RectU16Ext};
use crate::filter::{FilterContext, FilterPassPlan, PreparedGpuFilter};
use crate::paint::{PaintResolver, TextureSourceId};
use crate::scene::RecordedDraw;
use crate::schedule::allocate::AllocatedTextureRegion;
use crate::target::{
    DrawTarget, LayerTextureRegion, RootTarget, RoundBindings, TextureParity, TextureRegion,
};
use crate::{IntermediateTextureError, RenderError, Scene, blend::BlendStrip};
use alloc::vec::Vec;
use vello_common::filter::{FilterData, FilterLayerPlacement};
use vello_common::filter_effects::FilterPrimitive;
use vello_common::geometry::{RectU16, SizeU16};
use vello_common::peniko::BlendMode;
use vello_common::record::{
    CommandRecorder, Drawable, LayerBackdrop, LayerProps, Node, RecordedLayer, RecordedLayerKind,
};
use vello_common::strip::visit_strip_fill_segments;
use vello_common::strip_generator::StripStorage;
use vello_common::tile::Tile;

fn filter_preserves_transparent_zero(filter_data: &FilterData) -> bool {
    !filter_data.filter.graph.primitives.is_empty()
        && filter_data
            .filter
            .graph
            .primitives
            .iter()
            .all(|primitive| match primitive {
                FilterPrimitive::GaussianBlur { .. }
                | FilterPrimitive::Offset { .. }
                | FilterPrimitive::DropShadow { .. }
                | FilterPrimitive::DropShadowOnly { .. } => true,
                FilterPrimitive::ColorMatrix { matrix } => {
                    matrix[4] == 0.0
                        && matrix[9] == 0.0
                        && matrix[14] == 0.0
                        && matrix[19] == 0.0
                }
                _ => false,
            })
}

fn is_skipped_empty_backdrop_draw(
    backdrop_is_empty: bool,
    paint_resolver: PaintResolver<'_>,
    draw: &RecordedDraw,
) -> bool {
    if !backdrop_is_empty {
        return false;
    }
    let paint = match draw {
        RecordedDraw::Path(p) => &p.paint,
        RecordedDraw::Rect(r) => &r.paint,
    };
    matches!(
        paint_resolver.pack(paint).texture_source,
        Some(TextureSourceId::External(id)) if id == crate::FRAME_BACKDROP_TEXTURE
    )
}

fn rects_intersect_any(rects: &[RectU16], query: RectU16) -> bool {
    !query.is_empty() && rects.iter().any(|r| !r.intersect(query).is_empty())
}

/// Determines when two consecutive sibling `backdrop-filter` layers may share the same parent
/// snapshot and batch their capture/filter passes into one multi-instance `FilterPassPlan`.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BackdropOverlapMode {
    /// Strict CSS sampling isolation: serialize whenever an earlier sibling's painted bounds
    /// intersect a later sibling's filter-expanded `pixmap_bbox()`. Mathematically identical to
    /// serial per-element backdrop evaluation.
    StrictPixmapBbox,
    /// Visible-bounds isolation: batch siblings whose visible bounds (`child.bbox`) do not
    /// overlap, while keeping genuinely overlapping elements (such as a modal or toast drawn
    /// over an underlying HUD element) strictly serialized.
    VisibleChildBbox,
}

/// Default sibling backdrop overlap predicate used by [`Schedule::try_new_with_backdrop_empty`].
pub(crate) const DEFAULT_BACKDROP_OVERLAP_MODE: BackdropOverlapMode =
    BackdropOverlapMode::VisibleChildBbox;

#[inline]
fn backdrop_conflicts_with_prior(
    prior_painted: RectU16,
    candidate_child_bbox: RectU16,
    candidate_backdrop_pixmap_bbox: RectU16,
    mode: BackdropOverlapMode,
) -> bool {
    let query = match mode {
        BackdropOverlapMode::StrictPixmapBbox => candidate_backdrop_pixmap_bbox,
        BackdropOverlapMode::VisibleChildBbox => candidate_child_bbox,
    };
    !prior_painted.intersect(query).is_empty()
}

/// Returns `true` when `child` is a pure identity-composited regular layer with no nested
/// sub-layers and zero backdrop shift. By Porter-Duff SrcOver associativity, drawing its
/// filtered backdrop and foreground draws directly into `parent` is pixel-equivalent to
/// staging into a temporary `group` layer and compositing `group` back into `parent`.
#[inline]
fn can_compose_backdrop_directly(child: &RecordedLayer, backdrop: &LayerBackdrop) -> bool {
    matches!(child.kind, RecordedLayerKind::Regular)
        && child.props.blend_mode == BlendMode::default()
        && child.props.opacity == 1.0
        && child.props.mask.is_none()
        && child.props.clip_path.is_none()
        && backdrop.shift == (0, 0)
        && !child.bbox.is_empty()
        && backdrop.clip.bbox.intersect(child.bbox) == backdrop.clip.bbox
        && child.nodes.iter().all(|node| node.layer.is_none())
}

/// Dependency-ordered rendering rounds and their intermediate texture requirements.
#[derive(Debug)]
pub(crate) struct Schedule {
    /// Rendering rounds in execution order.
    rounds: Rounds,
    /// Intermediate textures required to execute this schedule.
    intermediate_textures: IntermediateTextureRequirements,
}

impl Schedule {
    pub(crate) fn try_new(
        storage: &mut ScheduleStorage,
        scene: &Scene,
        root_output_target: RootTarget,
        use_depth_buffer: bool,
        paint_resolver: PaintResolver<'_>,
        texture_size: SizeU16,
        backend_allocations: IntermediateTextureAllocations,
        max_textures: Option<usize>,
    ) -> Result<Self, RenderError> {
        Self::try_new_with_backdrop_empty(
            storage,
            scene,
            root_output_target,
            use_depth_buffer,
            paint_resolver,
            texture_size,
            backend_allocations,
            max_textures,
            false,
        )
    }

    pub(crate) fn try_new_with_backdrop_empty(
        storage: &mut ScheduleStorage,
        scene: &Scene,
        root_output_target: RootTarget,
        use_depth_buffer: bool,
        paint_resolver: PaintResolver<'_>,
        texture_size: SizeU16,
        backend_allocations: IntermediateTextureAllocations,
        max_textures: Option<usize>,
        backdrop_is_empty: bool,
    ) -> Result<Self, RenderError> {
        Self::try_new_with_options(
            storage,
            scene,
            root_output_target,
            use_depth_buffer,
            paint_resolver,
            texture_size,
            backend_allocations,
            max_textures,
            backdrop_is_empty,
            DEFAULT_BACKDROP_OVERLAP_MODE,
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal scheduler entry point forwarding explicit render options"
    )]
    pub(crate) fn try_new_with_options(
        storage: &mut ScheduleStorage,
        scene: &Scene,
        root_output_target: RootTarget,
        use_depth_buffer: bool,
        paint_resolver: PaintResolver<'_>,
        texture_size: SizeU16,
        backend_allocations: IntermediateTextureAllocations,
        max_textures: Option<usize>,
        backdrop_is_empty: bool,
        backdrop_overlap_mode: BackdropOverlapMode,
    ) -> Result<Self, RenderError> {
        storage.clear();

        let strip_storage = scene.strip_storage.borrow();
        let scene_bbox = RectU16::new(
            0,
            0,
            // Scene size is already snapped to tile coordinates.
            scene.recorder.scene_size.width(),
            scene.recorder.scene_size.height(),
        );

        let scheduler = Scheduler::new(
            &scene.recorder,
            scene_bbox,
            &strip_storage,
            root_output_target,
            use_depth_buffer,
            paint_resolver,
            texture_size,
            storage,
            backdrop_is_empty,
            backdrop_overlap_mode,
        );

        let schedule = scheduler.build()?;

        // Only return the schedule if it doesn't allocate more than allowed by the user.
        schedule
            .intermediate_textures
            .validate(backend_allocations, max_textures)?;

        Ok(schedule)
    }

    pub(crate) fn intermediate_texture_requirements(&self) -> IntermediateTextureRequirements {
        self.intermediate_textures
    }
}

/// Intermediate textures required to execute a [`Schedule`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct IntermediateTextureRequirements {
    /// Dimensions shared by every intermediate texture.
    pub(crate) size: SizeU16,
    /// Intermediate texture allocations required by the schedule.
    pub(crate) allocations: IntermediateTextureAllocations,
}

/// Counts of allocated or required intermediate textures.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct IntermediateTextureAllocations {
    /// Number of layer texture pages included for each parity.
    pub(crate) layer_pages: [usize; 2],
    /// Whether the shared scratch texture is included.
    pub(crate) scratch: bool,
}

impl IntermediateTextureAllocations {
    /// Combine the current set of allocations with another one.
    pub(crate) fn combine(self, existing: Self) -> Self {
        Self {
            layer_pages: core::array::from_fn(|index| {
                self.layer_pages[index].max(existing.layer_pages[index])
            }),
            scratch: self.scratch || existing.scratch,
        }
    }

    /// Return the total number of physical textures represented by these allocations.
    fn texture_count(self) -> usize {
        self.layer_pages.into_iter().sum::<usize>() + usize::from(self.scratch)
    }
}

impl IntermediateTextureRequirements {
    /// Validate that satisfying these requirements from the backend's existing allocations stays
    /// within the configured limit.
    pub(crate) fn validate(
        self,
        existing: IntermediateTextureAllocations,
        max_textures: Option<usize>,
    ) -> Result<(), IntermediateTextureError> {
        let retained_textures = self.allocations.combine(existing).texture_count();

        if let Some(max) = max_textures
            && retained_textures > max
        {
            return Err(IntermediateTextureError::LimitReached {
                required: retained_textures,
                max,
            });
        }

        Ok(())
    }
}

/// Plans concrete, executable rounds from a recorded scene.
#[derive(Debug)]
struct Scheduler<'a, 'p> {
    /// Recorded scene graph and draws being scheduled.
    recorder: &'a CommandRecorder<RecordedDraw>,
    /// Bounds of the root target in scene coordinates.
    scene_bbox: RectU16,
    /// Strip data referenced by recorded path draws and clips.
    strip_storage: &'a StripStorage,
    /// Destination used for root-level draws.
    root_render_target: RootTarget,
    /// Whether root-level opaque strips may use depth-buffer occlusion.
    use_depth_buffer: bool,
    /// Resolves recorded paints to their GPU representation.
    paint_resolver: PaintResolver<'a>,
    /// Allocation cursor defining the earliest round new work can use.
    cursor: Cursor,
    /// Dimensions shared by every intermediate texture.
    texture_size: SizeU16,
    /// Reusable buffers populated while constructing the schedule.
    storage: &'p mut ScheduleStorage,
    /// Whether [`crate::FRAME_BACKDROP_TEXTURE`] is known to be all-transparent `(0, 0, 0, 0)`.
    backdrop_is_empty: bool,
    /// Sibling overlap predicate used when batching consecutive `backdrop-filter` layers.
    backdrop_overlap_mode: BackdropOverlapMode,
    /// Whether the root stream actually requires rendering into an intermediate layer.
    root_uses_layer: bool,
}

impl<'a, 'p> Scheduler<'a, 'p> {
    /// Create a scheduler.
    #[expect(
        clippy::too_many_arguments,
        reason = "scheduler borrows all per-frame scheduling inputs explicitly"
    )]
    fn new(
        recorder: &'a CommandRecorder<RecordedDraw>,
        scene_bbox: RectU16,
        strip_storage: &'a StripStorage,
        root_render_target: RootTarget,
        use_depth_buffer: bool,
        paint_resolver: PaintResolver<'a>,
        texture_size: SizeU16,
        storage: &'p mut ScheduleStorage,
        backdrop_is_empty: bool,
        backdrop_overlap_mode: BackdropOverlapMode,
    ) -> Self {
        let mut scheduler = Self {
            recorder,
            scene_bbox,
            strip_storage,
            root_render_target,
            use_depth_buffer,
            paint_resolver,
            cursor: Cursor::new(Atlases::new(texture_size)),
            texture_size,
            storage,
            backdrop_is_empty,
            backdrop_overlap_mode,
            root_uses_layer: recorder.root_is_blend_target,
        };
        scheduler.root_uses_layer = scheduler.compute_root_uses_layer();
        scheduler
    }

    fn is_skipped_empty_backdrop_draw(&self, draw: &RecordedDraw) -> bool {
        is_skipped_empty_backdrop_draw(self.backdrop_is_empty, self.paint_resolver, draw)
    }

    fn draw_bbox(&self, draw: &RecordedDraw) -> Option<RectU16> {
        match draw {
            RecordedDraw::Path(p) => draw.bbox(&self.strip_storage.strips[p.strips.clone()]),
            RecordedDraw::Rect(_) => draw.bbox(&[]),
        }
    }

    fn record_draws_bboxes(&self, draws: &core::ops::Range<u32>, out: &mut Vec<RectU16>) {
        for draw in &self.recorder.draws[draws.start as usize..draws.end as usize] {
            if self.is_skipped_empty_backdrop_draw(draw) {
                continue;
            }
            if let Some(bbox) = self.draw_bbox(draw) {
                if !bbox.is_empty() {
                    out.push(bbox);
                }
            }
        }
    }

    fn compute_root_uses_layer(&self) -> bool {
        if !self.recorder.root_is_blend_target {
            return false;
        }
        if !self.backdrop_is_empty || self.recorder.has_non_default_blend {
            return true;
        }
        let mut painted = Vec::new();
        for cmd in &self.recorder.nodes {
            self.record_draws_bboxes(&cmd.draws, &mut painted);
            if let Some(child_id) = cmd.layer {
                let child = &self.recorder.layers[child_id as usize];
                if let Some(backdrop) = &child.backdrop {
                    if !filter_preserves_transparent_zero(&backdrop.filter)
                        || rects_intersect_any(&painted, backdrop.placement.pixmap_bbox())
                    {
                        return true;
                    }
                }
                if !child.bbox.is_empty() {
                    painted.push(child.bbox);
                }
            }
        }
        false
    }

    /// Build the complete dependency-ordered schedule.
    fn build(mut self) -> Result<Schedule, RenderError> {
        let mut rounds = Rounds::default();
        self.schedule_root(&mut rounds)?;

        // Since the strips should be rendered front-to-back.
        self.storage.buffers.draw_buffers.opaque.reverse();

        #[cfg(any(test, debug_assertions))]
        rounds.validate(&self.storage.buffers);

        let intermediate_textures = IntermediateTextureRequirements {
            size: self.texture_size,
            allocations: IntermediateTextureAllocations {
                layer_pages: rounds.required_layer_pages(),
                scratch: self.cursor.scratch_texture(),
            },
        };
        Ok(Schedule {
            rounds,
            intermediate_textures,
        })
    }

    /// Schedule the root command stream into the configured output target.
    fn schedule_root(&mut self, rounds: &mut Rounds) -> Result<(), RenderError> {
        let target = self.root_render_target;

        let mut state = TargetScheduleState::new(
            target,
            self.cursor.current_round(),
            self.scene_bbox,
            self.use_depth_buffer,
        );

        if self.root_uses_layer {
            // If the layer is a target of a non-default blending operation, we need to be able to
            // sample from it. However, this is not possible if we render directly into the
            // user-provided view. Therefore, we need to simulate a layer push, do all the rendering
            // there and then blit back into the main frame buffer.

            let opened_layer = self.open_root_layer();
            let layer = self.schedule_layer(opened_layer, !self.backdrop_is_empty, rounds)?;

            // Schedule the blit back into the main framebuffer.
            let draw_point = rounds.build_draw(
                &mut state,
                &mut self.storage.buffers.draw_buffers,
                Some((layer.sample_region, layer.ready)),
                |builder| {
                    builder.push_layer_fill(layer.sample_region, 1.0, None, self.strip_storage);
                },
            );

            // Once the blit back is done, we can release the temporary layer.
            self.clear_and_release_allocation(layer.allocation, draw_point.round, rounds);
        } else {
            for cmd in &self.recorder.nodes {
                // Remember: Each command node consists of a sequence of draws + an optional layer invocation.

                // First submit all the draws. Note that unlike for layers, it's fine to submit
                // the draws before scheduling the child node. This is because the root target is
                // _already_ allocated, so we don't need to ensure lazy allocation here.
                self.push_draws(&cmd.draws, &mut state, rounds);

                // Next, we schedule the layer node. This might trigger advances to our current
                // base round.
                let child = self.schedule_child_layer(cmd, state.draw_state.target_bbox, rounds)?;

                // Finally, we also schedule the layer sampling operation. It's guaranteed to be
                // a simple layer, since we know for sure that the root isn't a blend target.
                if let Some(child) = child {
                    self.compose_simple_layer(child.props, child.layer, &mut state, rounds);
                }
            }
        };

        Ok(())
    }

    /// Schedule an open layer bottom-up and return its completed, still-live allocation.
    fn schedule_layer(
        &mut self,
        mut layer: OpenLayer<'a>,
        seeded_with_content: bool,
        rounds: &mut Rounds,
    ) -> Result<ScheduledLayer, RenderError> {
        // Overall we follow a similar flow to `schedule_root` here.
        let has_full_content = seeded_with_content;
        let mut painted_rects: Vec<RectU16> = Vec::new();

        let mut cmd_idx = 0;
        while cmd_idx < layer.cmds.len() {
            let cmd = &layer.cmds[cmd_idx];
            if let Some(child) = cmd.layer.map(|id| &self.recorder.layers[id as usize]) {
                if let Some(backdrop) = &child.backdrop {
                    if self.backdrop_is_empty {
                        self.record_draws_bboxes(&cmd.draws, &mut painted_rects);
                    }
                    let elide_backdrop = self.backdrop_is_empty
                        && !has_full_content
                        && filter_preserves_transparent_zero(&backdrop.filter)
                        && !rects_intersect_any(&painted_rects, backdrop.placement.pixmap_bbox());
                    if !elide_backdrop {
                        let consumed = self.schedule_backdrop_batch(
                            &mut layer,
                            cmd_idx,
                            has_full_content,
                            &mut painted_rects,
                            rounds,
                        )?;
                        cmd_idx += consumed;
                        continue;
                    }
                }
            }

            // First make sure that the child node is scheduled, in case it exists. Unlike for root
            // layers, we need to make sure to do this _before_ pushing any draws.
            // TODO: Similarly to Vello CPU, flatten this to avoid stack overflows for deep layers
            let child = self.schedule_child_layer(cmd, layer.sample_placement.dest_bbox, rounds)?;

            // Keep this after `schedule_child_layer`: allocating lazily is what makes traversal
            // bottom-up with respect to memory, while still allowing compatible layers to batch.
            let target = self.ensure_layer_target(&mut layer)?;

            // Now schedule the draws.
            self.push_draws(&cmd.draws, &mut target.schedule_state, rounds);
            if self.backdrop_is_empty {
                self.record_draws_bboxes(&cmd.draws, &mut painted_rects);
            }

            // And optionally the composition of the child layer node.
            if let Some(child) = child {
                let child_bbox = child.layer.sample_region.layer_bbox;
                self.compose_layer(child.props, child.layer, &mut target.schedule_state, rounds)?;
                if self.backdrop_is_empty && !child_bbox.is_empty() {
                    painted_rects.push(child_bbox);
                }
            }
            cmd_idx += 1;
        }

        self.finish_layer(layer, rounds)
    }

    /// Schedule one or more consecutive non-conflicting sibling `backdrop-filter` layers together:
    ///
    /// - Phase A captures all batched siblings from the same parent snapshot into one shared
    ///   capture atlas page and schedules all of their filters into one multi-instance
    ///   `FilterPassPlan` (using existing pages only, so no extra intermediate textures are
    ///   allocated).
    /// - Phase B composites each sibling in original DOM order: pure identity-composited regular
    ///   siblings draw their filtered backdrop and foreground draws directly onto `parent` (skipping
    ///   both intermediate `staging` and `group` layers by SrcOver associativity), while general
    ///   siblings (non-unit opacity, non-default blend, mask, clip, filter, shift, or nested
    ///   sub-layers) route through the standard `staging -> group -> compose_layer` path.
    fn schedule_backdrop_batch(
        &mut self,
        layer: &mut OpenLayer<'a>,
        start_idx: usize,
        has_full_content: bool,
        painted_rects: &mut Vec<RectU16>,
        rounds: &mut Rounds,
    ) -> Result<usize, RenderError> {
        struct BatchedBackdrop<'a> {
            child: &'a RecordedLayer,
            backdrop: &'a LayerBackdrop,
            cap_alloc: allocate::Allocation,
            tmp_alloc: allocate::Allocation,
            capture_region: LayerTextureRegion,
            capture_ready: SchedulePoint,
            filtered: Option<ScheduledLayer>,
        }

        self.ensure_layer_target(layer)?;

        let first_cmd = &layer.cmds[start_idx];
        let first_child = &self.recorder.layers[first_cmd.layer.unwrap() as usize];
        let first_backdrop = first_child.backdrop.as_ref().unwrap();
        let capture_parity = self.layer_texture_parity(first_child.depth);

        // Push the first command's pre-layer draws onto `parent` before capturing.
        {
            let parent_state = &mut layer.target.as_mut().unwrap().schedule_state;
            self.push_draws(&first_cmd.draws, parent_state, rounds);
        }

        let first_cap_bbox = first_backdrop.placement.pixmap_bbox();
        let first_cap_alloc = self.cursor.allocate_layer(
            LayerAllocationRequest::with_filter_padding(first_cap_bbox, true, capture_parity),
        )?;
        let first_tmp_alloc = self.cursor.allocate_layer(
            LayerAllocationRequest::with_filter_padding(
                first_cap_alloc.allocation.region.rect,
                true,
                capture_parity.opposite(),
            ),
        )?;
        let cap_page = first_cap_alloc.allocation.region.target;
        let tmp_page = first_tmp_alloc.allocation.region.target;

        let mut prior_painted = Vec::new();
        if !first_child.bbox.is_empty() {
            prior_painted.push(first_child.bbox);
        }
        if !first_backdrop.clip.bbox.is_empty() && first_backdrop.clip.bbox != first_child.bbox {
            prior_painted.push(first_backdrop.clip.bbox);
        }
        let mut batch_backdrop_rects = Vec::new();
        if !first_cap_bbox.is_empty() {
            batch_backdrop_rects.push(first_cap_bbox);
        }

        let mut items = Vec::new();
        items.push(BatchedBackdrop {
            child: first_child,
            backdrop: first_backdrop,
            cap_alloc: first_cap_alloc,
            tmp_alloc: first_tmp_alloc,
            capture_region: LayerTextureRegion {
                texture: first_cap_alloc.allocation.region,
                layer_bbox: first_cap_bbox,
            },
            capture_ready: SchedulePoint::start(first_cap_alloc.round_idx),
            filtered: None,
        });

        let mut next_draws_bboxes = Vec::new();
        for next_cmd in &layer.cmds[start_idx + 1..] {
            let Some(next_child) = next_cmd.layer.map(|id| &self.recorder.layers[id as usize])
            else {
                break;
            };
            let Some(next_backdrop) = &next_child.backdrop else {
                break;
            };
            if self.layer_texture_parity(next_child.depth) != capture_parity {
                break;
            }

            next_draws_bboxes.clear();
            self.record_draws_bboxes(&next_cmd.draws, &mut next_draws_bboxes);
            let next_cap_bbox = next_backdrop.placement.pixmap_bbox();

            // Let the outer loop handle empty-backdrop elision cleanly.
            if self.backdrop_is_empty
                && !has_full_content
                && filter_preserves_transparent_zero(&next_backdrop.filter)
                && !rects_intersect_any(painted_rects, next_cap_bbox)
                && !rects_intersect_any(&prior_painted, next_cap_bbox)
                && !rects_intersect_any(&next_draws_bboxes, next_cap_bbox)
            {
                break;
            }

            // Do not hoist `next_cmd.draws` ahead of earlier batched items if they intersect
            // any earlier item's painted area or captured backdrop area.
            if next_draws_bboxes.iter().any(|&r| {
                rects_intersect_any(&prior_painted, r)
                    || rects_intersect_any(&batch_backdrop_rects, r)
            }) {
                break;
            }

            // Apply the configured sibling overlap predicate against all prior batched items.
            if prior_painted.iter().any(|&prior| {
                backdrop_conflicts_with_prior(
                    prior,
                    next_child.bbox,
                    next_cap_bbox,
                    self.backdrop_overlap_mode,
                )
            }) {
                break;
            }

            // Speculatively allocate both capture and filter-temporary regions on the exact same
            // atlas pages already in use so batching never adds intermediate GPU textures.
            let cap_req =
                LayerAllocationRequest::with_filter_padding(next_cap_bbox, true, capture_parity);
            let Some(cap_alloc) = self.cursor.try_allocate_on_page(&cap_req, cap_page) else {
                break;
            };
            let tmp_req = LayerAllocationRequest::with_filter_padding(
                cap_alloc.allocation.region.rect,
                true,
                capture_parity.opposite(),
            );
            let Some(tmp_alloc) = self.cursor.try_allocate_on_page(&tmp_req, tmp_page) else {
                self.cursor.deallocate_immediately(cap_alloc.allocation);
                break;
            };

            // Hoisting `next_cmd.draws` before Phase A capture is safe because it is disjoint from
            // all earlier items' painted and backdrop areas.
            if !next_cmd.draws.is_empty() {
                let parent_state = &mut layer.target.as_mut().unwrap().schedule_state;
                self.push_draws(&next_cmd.draws, parent_state, rounds);
                if self.backdrop_is_empty {
                    painted_rects.extend_from_slice(&next_draws_bboxes);
                }
            }

            if !next_child.bbox.is_empty() {
                prior_painted.push(next_child.bbox);
            }
            if !next_backdrop.clip.bbox.is_empty() && next_backdrop.clip.bbox != next_child.bbox {
                prior_painted.push(next_backdrop.clip.bbox);
            }
            if !next_cap_bbox.is_empty() {
                batch_backdrop_rects.push(next_cap_bbox);
            }

            items.push(BatchedBackdrop {
                child: next_child,
                backdrop: next_backdrop,
                cap_alloc,
                tmp_alloc,
                capture_region: LayerTextureRegion {
                    texture: cap_alloc.allocation.region,
                    layer_bbox: next_cap_bbox,
                },
                capture_ready: SchedulePoint::start(cap_alloc.round_idx),
                filtered: None,
            });
        }

        // Phase A1: capture all batched backdrops from the shared `parent` snapshot into `cap_page`.
        let (source, source_ready) = {
            let parent_state = &layer.target.as_ref().unwrap().schedule_state;
            (parent_state.draw_state.target, parent_state.ready)
        };
        for item in &mut items {
            let mut capture_state = TargetScheduleState::new(
                item.capture_region,
                item.cap_alloc.round_idx,
                item.capture_region.layer_bbox,
                false,
            );
            rounds.build_draw(
                &mut capture_state,
                &mut self.storage.buffers.draw_buffers,
                Some((source, source_ready)),
                |draw| draw.push_layer_fill(source, 1.0, None, self.strip_storage),
            );
            item.capture_ready = capture_state.ready;
        }

        // Phase A2: schedule all batched filters into the same round / multi-instance FilterPassPlan.
        for item in &mut items {
            let prepared = self.storage.filter_context.push(&item.backdrop.filter);
            if prepared.data.needs_copy_pass() {
                self.cursor.require_scratch_texture();
            }
            let textures = FilterTextureRegions::new(
                item.capture_region.texture,
                item.tmp_alloc.allocation.region,
            );
            let mut filter_point = item
                .capture_ready
                .max(SchedulePoint::start(item.tmp_alloc.round_idx))
                .after(RoundStage::filter(capture_parity));
            filter_point = rounds.bind_at_or_after(filter_point, textures.round_bindings());

            rounds.ensure_exists(filter_point.round);
            rounds.round_mut(filter_point.round).push_filter_op(
                capture_parity,
                &mut self.storage.buffers,
                FilterOp {
                    textures,
                    filter_data_offset: prepared.data_offset,
                    gpu_filter: prepared.data,
                },
            );
            self.clear_and_release_allocation(item.tmp_alloc.allocation, filter_point.round, rounds);

            let sample_region = LayerSamplePlacement::filter(item.backdrop.placement)
                .resolve_sample_region(item.capture_region);
            item.filtered = Some(ScheduledLayer {
                sample_region,
                allocation: item.cap_alloc.allocation,
                ready: filter_point,
            });
        }

        // Phase B: composite each sibling onto `parent` in exact original DOM order.
        let consumed = items.len();
        for item in items {
            let filtered = item.filtered.unwrap();
            if can_compose_backdrop_directly(item.child, item.backdrop) {
                let parent_state = &mut layer.target.as_mut().unwrap().schedule_state;
                self.draw_backdrop_sample(
                    filtered,
                    parent_state,
                    Some(&item.backdrop.clip),
                    rounds,
                );
                for node in &item.child.nodes {
                    self.push_draws(&node.draws, parent_state, rounds);
                }
            } else {
                let mut group = self.open_layer(item.child, item.child.bbox);
                self.stage_filtered_backdrop(&mut group, item.backdrop, filtered, rounds)?;
                let completed = self.schedule_layer(group, true, rounds)?;
                let parent_state = &mut layer.target.as_mut().unwrap().schedule_state;
                self.compose_layer(&item.child.props, completed, parent_state, rounds)?;
            }
            if self.backdrop_is_empty && !item.child.bbox.is_empty() {
                painted_rects.push(item.child.bbox);
            }
        }

        Ok(consumed)
    }

    fn stage_filtered_backdrop(
        &mut self,
        group: &mut OpenLayer<'a>,
        backdrop: &'a LayerBackdrop,
        filtered: ScheduledLayer,
        rounds: &mut Rounds,
    ) -> Result<(), RenderError> {
        // The filtered result and its destination use the same atlas parity.
        // Stage only the visible part on the opposite atlas before drawing it into the layer.
        let bounds = filtered.sample_region.layer_bbox;
        let mut staging = OpenLayer {
            cmds: &[],
            filter: None,
            texture_parity: group.texture_parity.opposite(),
            bbox: bounds,
            sample_placement: LayerSamplePlacement::regular(bounds),
            target: None,
        };
        let target = self.ensure_layer_target(&mut staging)?;
        self.draw_backdrop_sample(filtered, &mut target.schedule_state, None, rounds);
        let mut staged = self.finish_layer(staging, rounds)?;
        staged.sample_region.layer_bbox = staged.sample_region.layer_bbox.shift(backdrop.shift);
        let target = self.ensure_layer_target(group)?;
        self.draw_backdrop_sample(
            staged,
            &mut target.schedule_state,
            Some(&backdrop.clip),
            rounds,
        );
        Ok(())
    }

    fn draw_backdrop_sample(
        &mut self,
        sample: ScheduledLayer,
        target: &mut TargetScheduleState<LayerTextureRegion>,
        clip: Option<&vello_common::record::LayerClip>,
        rounds: &mut Rounds,
    ) {
        let ready = sample
            .ready
            .max(SchedulePoint::start(self.cursor.current_round()));
        let point = rounds.build_draw(
            target,
            &mut self.storage.buffers.draw_buffers,
            Some((sample.sample_region, ready)),
            |draw| draw.push_layer_fill(sample.sample_region, 1.0, clip, self.strip_storage),
        );
        self.clear_and_release_allocation(sample.allocation, point.round, rounds);
    }

    fn finish_layer(
        &mut self,
        mut layer: OpenLayer<'a>,
        rounds: &mut Rounds,
    ) -> Result<ScheduledLayer, RenderError> {
        // In case there weren't any commands, still make sure the target exists.
        self.ensure_layer_target(&mut layer)?;

        let mut target = layer.target.take().unwrap();

        let region = target.schedule_state.draw_state.target;

        if let Some(filter) = target.filter {
            let temporary = self.cursor.allocate_layer(LayerAllocationRequest::with_filter_padding(
                region.texture.rect,
                true,
                region.texture.target.texture_parity.opposite(),
            ))?;
            let textures = FilterTextureRegions::new(region.texture, temporary.allocation.region);

            if filter.data.needs_copy_pass() {
                self.cursor.require_scratch_texture();
            }

            // Now we determine the point at which we can perform the filter operation.
            let mut filter_point =
                // Obviously, we first need to wait until rendering of the underlying layer finished.
                target.schedule_state.ready
                // Then, we must wait until our reserved space in the atlas is available.
                .max(SchedulePoint::start(temporary.round_idx))
                // Finally, wait until we reach the filter stage.
                .after(RoundStage::filter(region.texture.target.texture_parity));

            // Now find the _actual_ schedule point that corresponds to a round that matches our
            // requirements for texture bindings.
            filter_point = rounds.bind_at_or_after(filter_point, textures.round_bindings());

            rounds.ensure_exists(filter_point.round);
            rounds.round_mut(filter_point.round).push_filter_op(
                region.texture.target.texture_parity,
                &mut self.storage.buffers,
                FilterOp {
                    textures,
                    filter_data_offset: filter.data_offset,
                    gpu_filter: filter.data,
                },
            );

            self.clear_and_release_allocation(temporary.allocation, filter_point.round, rounds);

            // Since we need to apply a filter, update the state of the current target.
            target.schedule_state.ready = filter_point;
        }

        let scheduled = ScheduledLayer {
            sample_region: layer.sample_placement.resolve_sample_region(region),
            allocation: target.allocation,
            ready: target.schedule_state.ready,
        };

        Ok(scheduled)
    }

    /// Resolve and schedule the optional child layer referenced by a command node.
    fn schedule_child_layer(
        &mut self,
        cmd: &Node,
        parent_bounds: RectU16,
        rounds: &mut Rounds,
    ) -> Result<Option<PreparedChild<'a>>, RenderError> {
        let Some(layer_id) = cmd.layer else {
            return Ok(None);
        };

        let layer = &self.recorder.layers[layer_id as usize];

        // TODO: Change recording so layers with empty bboxes are not emitted in the first place.
        let mut bbox = if layer.bbox.is_empty() {
            if layer.props.blend_mode.is_destructive() {
                // Unlike in the non-destructive case, empty *destructive* layers are
                // not a no-op, and we need to clear the whole parent region.
                parent_bounds
            } else {
                return Ok(None);
            }
        } else {
            layer.bbox
        };

        // We cannot do this for filter layers, because the filter needs to be applied to the whole
        // region _BEFORE_ applying clips. Instead, the clip is simply applied when sampling from
        // the filter layer. However, for non-filter layers, we can reduce the work to the clip
        // bbox.
        if matches!(layer.kind, RecordedLayerKind::Regular) {
            bbox = layer
                .props
                .clip_path
                .as_ref()
                .map_or(bbox, |clip| bbox.intersect(clip.bbox));
        }

        if bbox.is_empty() {
            return Ok(None);
        }

        let opened_layer = self.open_layer(layer, bbox);
        let scheduled = self.schedule_layer(opened_layer, false, rounds)?;

        Ok(Some(PreparedChild {
            props: &layer.props,
            layer: scheduled,
        }))
    }

    /// Create an unallocated scheduling view of a recorded layer with the given visible bounds.
    fn open_layer(&self, layer: &'a RecordedLayer, bbox: RectU16) -> OpenLayer<'a> {
        let (sample_placement, filter) = match &layer.kind {
            RecordedLayerKind::Regular => (LayerSamplePlacement::regular(bbox), None),
            RecordedLayerKind::Filter { placement, filter_data } => {
                (LayerSamplePlacement::filter(*placement), Some(filter_data))
            }
        };

        OpenLayer {
            cmds: &layer.nodes,
            filter,
            texture_parity: self.layer_texture_parity(layer.depth),
            bbox,
            sample_placement,
            target: None,
        }
    }

    /// Represent the root command stream as an intermediate layer that can be sampled.
    fn open_root_layer(&self) -> OpenLayer<'a> {
        OpenLayer {
            cmds: &self.recorder.nodes,
            filter: None,
            texture_parity: TextureParity::Odd,
            bbox: self.scene_bbox,
            sample_placement: LayerSamplePlacement::regular(self.scene_bbox),
            target: None,
        }
    }

    /// Select the texture group for a recorded layer depth.
    fn layer_texture_parity(&self, layer_depth: usize) -> TextureParity {
        TextureParity::from_parity(layer_depth + usize::from(self.root_uses_layer))
    }

    /// Append a recorded draw range to the next compatible draw pass for the target.
    fn push_draws<T: ScheduleTarget>(
        &mut self,
        draws: &core::ops::Range<u32>,
        state: &mut TargetScheduleState<T>,
        rounds: &mut Rounds,
    ) {
        if draws.is_empty() {
            return;
        }
        let slice = &self.recorder.draws[draws.start as usize..draws.end as usize];
        if self.backdrop_is_empty && slice.iter().all(|draw| self.is_skipped_empty_backdrop_draw(draw)) {
            return;
        }

        let backdrop_is_empty = self.backdrop_is_empty;
        let paint_resolver = self.paint_resolver;
        let strip_storage = self.strip_storage;
        rounds.build_draw(
            state,
            &mut self.storage.buffers.draw_buffers,
            // Normal draws don't depend on any child layer.
            None,
            |builder| {
                for draw in slice {
                    if !is_skipped_empty_backdrop_draw(backdrop_is_empty, paint_resolver, draw) {
                        builder.push_draw(draw, strip_storage, paint_resolver);
                    }
                }
            },
        );
    }

    /// Compose a rendered child into a parent layer.
    fn compose_layer(
        &mut self,
        child_props: &LayerProps,
        child_layer: ScheduledLayer,
        parent_state: &mut TargetScheduleState<LayerTextureRegion>,
        rounds: &mut Rounds,
    ) -> Result<(), RenderError> {
        let blend_mode = child_props.blend_mode;
        let opacity = child_props.opacity;

        if blend_mode == BlendMode::default() {
            self.compose_simple_layer(child_props, child_layer, parent_state, rounds);

            return Ok(());
        }

        // If we don't have default src-over, we need to schedule a blend operation.

        let parent_region = parent_state.draw_state.target;
        // See the comment in `RecordedLayer::bbox`. The child layer bbox is not necessarily
        // contained within the parent layer bbox, but later code assumes that we only sample
        // pixels contained within the parent layer bbox, so constrain it to the parent region.
        let child_region = child_layer.sample_region.crop_to(parent_region.layer_bbox);

        // For non-destructive blend modes, choose the (smaller) child bbox as the
        // affected region. Otherwise, we need to choose the (larger) parent bbox, since
        // any pixel that doesn't lie in the child needs to be cleared.
        let mut blend_bbox = if blend_mode.is_destructive() {
            parent_region.layer_bbox
        } else {
            child_region.layer_bbox
        };

        // Clips associated with the child layer also reduce the affected area of the blend.
        if let Some(clip_path) = &child_props.clip_path {
            blend_bbox = blend_bbox.intersect(clip_path.bbox);
        }

        // If the affected area would be empty, nothing to do, so just release the child and
        // we are done.
        // TODO: As mentioned elsewhere, we should change the recording so that such layers aren't
        // produced in the first place.
        if blend_bbox.is_empty() {
            // This one needs a bit of special-casing compared to the other ones.
            let round =
                // Before deallocating, we need to make sure the child has been rendered
                // in the first place.
                child_layer.ready
                // However, it's possible that in the meanwhile, we've advanced to a new round.
                // We can't deallocate in the past, so we need to max it with the current round.
                .round.max(self.cursor.current_round());

            // If we choose `cursor.current_round`, there is no guarantee that the child layer
            // texture is actually currently bound. Therefore, find a compatible round at or after
            // that point.
            let bindings = RoundBindings::new(child_layer.allocation.region.target);
            let point = rounds.bind_at_or_after(SchedulePoint::start(round), bindings);

            self.clear_and_release_allocation(child_layer.allocation, point.round, rounds);

            return Ok(());
        }

        // If there is a clip path associated, blending should be limited to its area.
        let clip_strips = child_props.clip_path.as_ref().map(|clip_path| {
            let start = self.storage.buffers.blend_strips.len();
            let strips = &self.strip_storage.strips[clip_path.strip_range.clone()];
            // As mentioned in the documentation of `ScratchTexture`, in the scratch atlas we use
            // the same space as the allocation of the parent layer.
            let geometry_shift = parent_region.geometry_shift();
            let tile_bounds = blend_bbox.to_tile_bounds();

            visit_strip_fill_segments(
                strips,
                tile_bounds,
                &mut self.storage.buffers.blend_strips,
                |blend_strips, segment| {
                    blend_strips.push(BlendStrip::from_fill_segment(
                        segment.shift(geometry_shift),
                        Some(segment.alpha_idx / u32::from(Tile::HEIGHT)),
                    ));
                },
                |blend_strips, segment| {
                    blend_strips.push(BlendStrip::from_fill_segment(
                        segment.shift(geometry_shift),
                        None,
                    ));
                },
            );

            let end = self.storage.buffers.blend_strips.len();
            u32::try_from(start).unwrap()..u32::try_from(end).unwrap()
        });

        // TODO: We could add an optimization here that early exits early if clip strips
        // is empty.

        let parent_texture_parity = parent_region.texture.target.texture_parity;
        self.cursor.require_scratch_texture();

        let blend_stage = RoundStage::blend(parent_texture_parity);
        let blend_binding = RoundBindings::new(parent_region.texture.target)
            .merge(RoundBindings::new(child_region.texture.target))
            .expect("parent and child layers must have compatible texture parities");
        let mut blend_point =
            // A blend must execute after the parent is ready.
             parent_state.ready
            // The child must also be ready.
            .max(child_layer.ready)
            // And we must have reached the blend stage.
            .after(blend_stage);
        // Then, simply find the next round that matches binds the parent and child texture.
        blend_point = rounds.bind_at_or_after(blend_point, blend_binding);

        rounds.ensure_exists(blend_point.round);
        rounds.round_mut(blend_point.round).push_blend_op(
            parent_texture_parity,
            &mut self.storage.buffers,
            BlendOp {
                parent_region,
                child_region,
                blend_bbox,
                blend_mode,
                opacity,
                clip_strips,
            },
        );

        // And make sure to release the child now that it's been composited into the parent.
        self.clear_and_release_allocation(child_layer.allocation, blend_point.round, rounds);

        // Make sure the layer's ready state accounts for the blend operation.
        parent_state.ready = blend_point;

        Ok(())
    }

    /// Compose a completed child by drawing it directly into its parent using source-over.
    fn compose_simple_layer<T: ScheduleTarget>(
        &mut self,
        props: &LayerProps,
        child_layer: ScheduledLayer,
        parent_state: &mut TargetScheduleState<T>,
        rounds: &mut Rounds,
    ) {
        // Schedule the actual layer fill command.
        let draw_point = rounds.build_draw(
            parent_state,
            &mut self.storage.buffers.draw_buffers,
            Some((child_layer.sample_region, child_layer.ready)),
            |builder| {
                builder.push_layer_fill(
                    child_layer.sample_region,
                    props.opacity,
                    props.clip_path.as_ref(),
                    self.strip_storage,
                );
            },
        );

        // Now that the child layer has been composited into the parent, don't forget to release
        // the child layer at the end of this round, since its rendered representation does not
        // need to be retained in the layer texture anymore!
        self.clear_and_release_allocation(child_layer.allocation, draw_point.round, rounds);

        // The parent's ready state is already updated by `build_draw`.
    }

    /// Schedule an allocation to be cleared and released after the given round.
    fn clear_and_release_allocation(
        &mut self,
        allocation: AllocatedTextureRegion,
        round_idx: usize,
        rounds: &mut Rounds,
    ) {
        let clear_region = allocation.clear_region();

        // This is a very defensive check, but a pretty important one, thus worth keeping
        // as a normal assertion instead of debug assertion. It shouldn't be triggered
        // in assuming our scheduler is correct, but if it does, it's better to crash.
        //
        // Callers just provide a schedule point, but in case there is a bug, it could happen
        // the callers supply a wrong round where a different pair of textures is actually
        // bound. In this case, in case two different atlases both have an image with ID
        // 0, we could potentially clear and deallocate the wrong one without noticing.
        // Therefore, ensure that the current round actually binds the correct texture that
        // is intended to be cleared.
        assert_eq!(
            rounds
                .round_mut(round_idx)
                .texture_binding
                .layer_id(clear_region.target.texture_parity),
            Some(clear_region.target),
            "the clear round must bind the allocation's exact texture page"
        );

        rounds.push_layer_clear(
            round_idx,
            clear_region.target.texture_parity,
            clear_region.rect,
        );

        self.cursor.release(allocation, round_idx);
    }

    /// Lazily allocate a target for an open layer and return its scheduling state.
    fn ensure_layer_target<'b>(
        &mut self,
        layer: &'b mut OpenLayer<'a>,
    ) -> Result<&'b mut LayerTarget, RenderError> {
        if layer.target.is_none() {
            let filter = layer.filter.map(|data| self.storage.filter_context.push(data));
            let request = LayerAllocationRequest::with_filter_padding(
                layer.bbox,
                filter.is_some(),
                layer.texture_parity,
            );
            // Note: this might advance the base round, in case the atlas is already full,
            // and we therefore need to advance the round cursor until enough space has been
            // freed.
            let allocation = self.cursor.allocate_layer(request)?;
            let round = allocation.round_idx;
            let allocation = allocation.allocation;
            let region = LayerTextureRegion {
                texture: allocation.region,
                layer_bbox: layer.bbox,
            };

            let schedule_state = TargetScheduleState::new_layer(region, round);
            layer.target = Some(LayerTarget {
                allocation,
                filter,
                schedule_state,
            });
        }

        Ok(layer.target.as_mut().unwrap())
    }
}

/// A layer that has been scheduled and can be sampled by its parent.
#[must_use = "scheduled layers must be released"]
#[derive(Debug)]
struct ScheduledLayer {
    /// Atlas allocation retained until the parent finishes sampling this layer.
    allocation: AllocatedTextureRegion,
    /// Texture region and scene-space bounds sampled by the parent.
    sample_region: LayerTextureRegion,
    /// Point after which the rendered layer contents are available.
    ready: SchedulePoint,
}

/// A recorded child node paired with its scheduled layer contents.
#[derive(Debug)]
struct PreparedChild<'a> {
    /// Composition properties recorded on the child invocation.
    props: &'a LayerProps,
    /// Scheduled contents to compose into the parent.
    layer: ScheduledLayer,
}

/// A recorded layer whose intermediate target may not have been allocated yet.
#[derive(Debug)]
struct OpenLayer<'a> {
    /// Recorded command nodes belonging to the layer.
    cmds: &'a [Node],
    /// Foreground filter evaluated after all draws.
    filter: Option<&'a FilterData>,
    /// Texture group into which this layer must be allocated.
    texture_parity: TextureParity,
    /// Bounds that must be rendered into the layer allocation.
    bbox: RectU16,
    /// Placement used when the completed layer is sampled by its parent.
    sample_placement: LayerSamplePlacement,
    /// Lazily allocated target and its scheduling state.
    target: Option<LayerTarget>,
}

/// Maps a rendered layer allocation to the region sampled by its parent.
#[derive(Debug, Clone, Copy)]
struct LayerSamplePlacement {
    /// Offset within the rendered layer at which the region sampled by the parent begins.
    src_offset: (u16, u16),
    /// Bounds where the sampled region is placed in the parent.
    dest_bbox: RectU16,
}

impl LayerSamplePlacement {
    fn regular(bbox: RectU16) -> Self {
        Self {
            src_offset: (0, 0),
            dest_bbox: bbox,
        }
    }

    fn filter(placement: FilterLayerPlacement) -> Self {
        Self {
            src_offset: placement.src_origin(),
            dest_bbox: placement.dest_bbox(),
        }
    }

    fn resolve_sample_region(self, allocation: LayerTextureRegion) -> LayerTextureRegion {
        let x0 = allocation.texture.rect.x0 + self.src_offset.0;
        let y0 = allocation.texture.rect.y0 + self.src_offset.1;

        LayerTextureRegion {
            texture: TextureRegion {
                target: allocation.texture.target,
                rect: RectU16::new(
                    x0,
                    y0,
                    x0 + self.dest_bbox.width(),
                    y0 + self.dest_bbox.height(),
                ),
            },
            layer_bbox: self.dest_bbox,
        }
    }
}

/// Allocated render target and state associated with an open layer.
#[derive(Debug)]
struct LayerTarget {
    /// Atlas allocation backing the layer.
    allocation: AllocatedTextureRegion,
    /// Prepared filter applied after the layer's draws, if any.
    filter: Option<PreparedGpuFilter>,
    /// Dependency state for operations targeting this layer.
    schedule_state: TargetScheduleState<LayerTextureRegion>,
}

impl Rounds {
    fn build_draw<T: ScheduleTarget>(
        &mut self,
        state: &mut TargetScheduleState<T>,
        draw_buffers: &mut DrawBuffers,
        sampled_layer: Option<(LayerTextureRegion, SchedulePoint)>,
        f: impl FnOnce(&mut DrawBuilder<'_, T>),
    ) -> SchedulePoint {
        let sampled_layer_round_bindings = sampled_layer
            .map_or_else(RoundBindings::default, |(region, _)| {
                RoundBindings::new(region.texture.target)
            });

        let round_bindings = state
            .draw_state
            .target
            .round_bindings()
            .merge(sampled_layer_round_bindings)
            .expect("draw target and sampled layer must have compatible texture parities");

        // Determine when the draw is safe to execute.
        let mut draw_point = sampled_layer.map_or_else(
            || state.next_draw(),
            |(_, ready)| state.next_draw_after(ready),
        );
        // While also ensuring the chosen round has a compatible texture binding.
        draw_point = self.bind_at_or_after(draw_point, round_bindings);
        state.ready = draw_point;
        self.ensure_exists(draw_point.round);
        let target_round = self.round_mut(draw_point.round);
        let target_draw = state.draw_state.target.draw_mut(target_round);

        let mut builder = DrawBuilder::new(target_draw, draw_buffers, &mut state.draw_state);
        f(&mut builder);

        draw_point
    }
}

/// Reusable operation data referenced by ranges in a [`Schedule`].
#[derive(Debug, Default)]
pub(crate) struct ScheduleBuffers {
    /// Strip data and per-draw range metadata.
    pub(crate) draw_buffers: DrawBuffers,
    /// Filter operations referenced by ranges in scheduled rounds.
    pub(crate) filter_ops: Vec<FilterOp>,
    /// Blend operations referenced by ranges in scheduled rounds.
    pub(crate) blend_ops: Vec<BlendOp>,
    /// Clip strips referenced by non-default blend operations.
    pub(crate) blend_strips: Vec<BlendStrip>,
}

impl ScheduleBuffers {
    fn clear(&mut self) {
        self.draw_buffers.clear();
        self.filter_ops.clear();
        self.blend_ops.clear();
        self.blend_strips.clear();
    }
}

/// Persistent buffers used to build schedules across frames.
#[derive(Debug, Default)]
pub(crate) struct ScheduleStorage {
    /// Reusable operation and strip buffers.
    pub(crate) buffers: ScheduleBuffers,
    /// GPU filter data accumulated while scheduling the scene.
    pub(crate) filter_context: FilterContext,
    /// Reusable pass plan populated immediately before filter execution.
    filter_pass_plan: FilterPassPlan,
}

impl ScheduleStorage {
    fn clear(&mut self) {
        self.buffers.clear();
        self.filter_context.clear();
    }
}

/// State for scheduling draws to a specific target.
#[derive(Debug)]
struct TargetScheduleState<T: ScheduleTarget> {
    /// The underlying draw state.
    draw_state: DrawState<T>,
    /// Point after which all currently scheduled contents of this target are available.
    ready: SchedulePoint,
}

impl<T: ScheduleTarget> TargetScheduleState<T> {
    fn new(target: T, start_round: usize, target_bbox: RectU16, use_depth_buffer: bool) -> Self {
        Self {
            draw_state: DrawState::new(target, target_bbox, use_depth_buffer),
            ready: SchedulePoint::start(start_round),
        }
    }

    /// Return the earliest point at which another draw can be appended to this target.
    ///
    /// If [`Self::ready`] is already at this target's draw stage, the new draw can be batched into
    /// the same pass. Otherwise, it must use the next occurrence of the target's draw stage. The
    /// resulting point can therefore be later than [`Self::ready`]. For example, assume we have a
    /// sequence of three nested layers allocated as follows:
    ///
    /// - L0 in odd texture
    /// - L1 in even texture
    /// - L2 in odd texture
    ///
    /// In a round, we first execute even blends, so we do `Blend(L1, L2)`. L1 is now ready for L0
    /// to sample _in that same round_, so [`Self::ready`] of L1 will still have the same round
    /// index. However, if we want to append more draws to L1, we need to wait until the next round,
    /// since all draws in a round happen before blend ops. Since the next draw depends on the
    /// previous blend to have finished, it cannot happen in the same round anymore.
    fn next_draw(&self) -> SchedulePoint {
        self.ready.after_or_at(self.draw_state.target.draw_stage())
    }

    /// Return the earliest draw point that executes after an external dependency.
    fn next_draw_after(&self, dependency: SchedulePoint) -> SchedulePoint {
        dependency
            .after_or_at(self.draw_state.target.draw_stage())
            .max(self.next_draw())
    }
}

impl TargetScheduleState<LayerTextureRegion> {
    fn new_layer(target: LayerTextureRegion, base_round: usize) -> Self {
        Self::new(target, base_round, target.layer_bbox, false)
    }
}

trait ScheduleTarget: DrawTarget {
    fn draw_mut<'a>(&self, round: &'a mut Round) -> &'a mut Draw;
    fn draw_stage(&self) -> RoundStage;
    fn round_bindings(&self) -> RoundBindings;
}

impl ScheduleTarget for RootTarget {
    fn draw_mut<'a>(&self, round: &'a mut Round) -> &'a mut Draw {
        round.root_draw_mut()
    }

    fn draw_stage(&self) -> RoundStage {
        RoundStage::RootDraw
    }

    fn round_bindings(&self) -> RoundBindings {
        RoundBindings::default()
    }
}

impl ScheduleTarget for LayerTextureRegion {
    fn draw_mut<'a>(&self, round: &'a mut Round) -> &'a mut Draw {
        round.layer_draw_mut(self.texture.target.texture_parity)
    }

    fn draw_stage(&self) -> RoundStage {
        RoundStage::draw(self.texture.target.texture_parity)
    }

    fn round_bindings(&self) -> RoundBindings {
        RoundBindings::new(self.texture.target)
    }
}

#[cfg(test)]
mod empty_backdrop_tests {
    use super::*;
    use alloc::vec;
    use vello_common::filter_effects::{EdgeMode, Filter};
    use vello_common::kurbo::{Rect, Shape};
    use vello_common::peniko::color::palette::css::{BLUE, RED, WHITE};

    fn schedule_scene(scene: &Scene, backdrop_is_empty: bool) -> (Schedule, ScheduleStorage) {
        let mut storage = ScheduleStorage::default();
        let encoded = &scene.encoded_paints;
        let offsets = vec![0; encoded.len()];
        let schedule = Schedule::try_new_with_backdrop_empty(
            &mut storage,
            scene,
            RootTarget::UserSurface,
            true,
            PaintResolver::new(encoded, &offsets),
            SizeU16::new(256),
            IntermediateTextureAllocations::default(),
            Some(8),
            backdrop_is_empty,
        )
        .expect("schedule");
        (schedule, storage)
    }

    fn blur_filter(std_dev: f32) -> Filter {
        Filter::from_primitive(FilterPrimitive::GaussianBlur {
            std_deviation: std_dev,
            edge_mode: EdgeMode::Duplicate,
        })
    }

    fn flood_filter() -> Filter {
        Filter::from_primitive(FilterPrimitive::Flood { color: RED })
    }

    fn invert_like_color_matrix_filter() -> Filter {
        // Non-zero constant bias in RGB rows (offset column [4, 9, 14] = 1.0)
        Filter::from_primitive(FilterPrimitive::ColorMatrix {
            matrix: [
                -1.0, 0.0, 0.0, 0.0, 1.0, //
                0.0, -1.0, 0.0, 0.0, 1.0, //
                0.0, 0.0, -1.0, 0.0, 1.0, //
                0.0, 0.0, 0.0, 1.0, 0.0, //
            ],
        })
    }

    fn push_floating_hud_button(scene: &mut Scene, rect: Rect, backdrop: Filter) {
        let clip = rect.to_path(0.1);
        scene.push_clip_path(&clip);
        scene.push_backdrop_layer(&clip, BlendMode::default(), 1.0, None, backdrop);
        scene.set_paint(WHITE.with_alpha(0.3));
        scene.fill_rect(&rect);
        scene.pop_layer();
        scene.pop_clip();
    }

    #[test]
    fn empty_backdrop_elides_floating_hud_blur_and_root_intermediate_layer() {
        let mut scene = Scene::new(128, 128);
        push_floating_hud_button(&mut scene, Rect::new(4.0, 4.0, 28.0, 28.0), blur_filter(10.0));
        push_floating_hud_button(
            &mut scene,
            Rect::new(96.0, 96.0, 120.0, 120.0),
            blur_filter(10.0),
        );
        scene.prepend_backdrop_image(crate::FRAME_BACKDROP_TEXTURE);

        let (_sched_empty, storage_empty) = schedule_scene(&scene, true);
        assert_eq!(
            storage_empty.buffers.filter_ops.len(),
            0,
            "floating HUD buttons over empty transparent backdrop must emit 0 filter passes"
        );

        let (_sched_live, storage_live) = schedule_scene(&scene, false);
        assert_eq!(
            storage_live.buffers.filter_ops.len(),
            2,
            "live desktop backdrop must still run full blur passes for both HUD buttons"
        );
    }

    #[test]
    fn empty_backdrop_preserves_blur_for_overlapping_ui_layers() {
        let mut scene = Scene::new(128, 128);
        // Prior UI panel painted behind the modal
        scene.set_paint(BLUE);
        scene.fill_rect(&Rect::new(16.0, 16.0, 112.0, 112.0));
        // Floating modal with backdrop-filter overlapping that UI panel
        push_floating_hud_button(
            &mut scene,
            Rect::new(32.0, 32.0, 96.0, 96.0),
            blur_filter(6.0),
        );
        scene.prepend_backdrop_image(crate::FRAME_BACKDROP_TEXTURE);

        let (_sched, storage) = schedule_scene(&scene, true);
        assert_eq!(
            storage.buffers.filter_ops.len(),
            1,
            "UI-over-UI modal overlapping earlier UI draws must keep full backdrop blur"
        );
    }

    #[test]
    fn empty_backdrop_preserves_non_zero_preserving_filters() {
        for filter in [flood_filter(), invert_like_color_matrix_filter()] {
            let mut scene = Scene::new(128, 128);
            push_floating_hud_button(&mut scene, Rect::new(16.0, 16.0, 48.0, 48.0), filter);
            scene.prepend_backdrop_image(crate::FRAME_BACKDROP_TEXTURE);

            let (_sched, storage) = schedule_scene(&scene, true);
            assert_eq!(
                storage.buffers.filter_ops.len(),
                1,
                "non-zero-preserving backdrop filter must never be elided"
            );
        }
    }

    #[test]
    fn empty_backdrop_handles_disjoint_prior_ui_and_overlapping_sibling() {
        let mut scene = Scene::new(128, 128);
        // Earlier UI panel in top-left corner ONLY
        scene.set_paint(BLUE);
        scene.fill_rect(&Rect::new(0.0, 0.0, 20.0, 20.0));
        // Button 1 overlaps top-left panel -> MUST blur
        push_floating_hud_button(&mut scene, Rect::new(8.0, 8.0, 28.0, 28.0), blur_filter(4.0));
        // Button 2 sits in bottom-right corner far from top-left panel -> MUST elide blur
        push_floating_hud_button(
            &mut scene,
            Rect::new(100.0, 100.0, 124.0, 124.0),
            blur_filter(4.0),
        );
        scene.prepend_backdrop_image(crate::FRAME_BACKDROP_TEXTURE);

        let (_sched, storage) = schedule_scene(&scene, true);
        assert_eq!(
            storage.buffers.filter_ops.len(),
            1,
            "only the overlapping backdrop button should emit a blur pass"
        );
    }
}

#[cfg(test)]
mod sibling_backdrop_batch_tests {
    use super::*;
    use alloc::vec;
    use vello_common::filter_effects::{EdgeMode, Filter};
    use vello_common::kurbo::{Rect, Shape};
    use vello_common::peniko::color::palette::css::WHITE;

    fn schedule_with_mode(
        scene: &Scene,
        mode: BackdropOverlapMode,
        texture_size: SizeU16,
        max_textures: Option<usize>,
    ) -> (Schedule, ScheduleStorage) {
        let mut storage = ScheduleStorage::default();
        let encoded = &scene.encoded_paints;
        let offsets = vec![0; encoded.len()];
        let schedule = Schedule::try_new_with_options(
            &mut storage,
            scene,
            RootTarget::UserSurface,
            true,
            PaintResolver::new(encoded, &offsets),
            texture_size,
            IntermediateTextureAllocations::default(),
            max_textures,
            false,
            mode,
        )
        .expect("schedule");
        (schedule, storage)
    }

    fn count_filter_rounds(schedule: &Schedule, storage: &ScheduleStorage) -> usize {
        schedule
            .rounds
            .iter()
            .map(|round| {
                round
                    .layer_passes(&storage.buffers)
                    .filter(|pass| pass.filter.is_some())
                    .count()
            })
            .sum()
    }

    fn blur_filter(std_dev: f32) -> Filter {
        Filter::from_primitive(FilterPrimitive::GaussianBlur {
            std_deviation: std_dev,
            edge_mode: EdgeMode::Duplicate,
        })
    }

    fn push_hud_slot(scene: &mut Scene, rect: Rect, opacity: f32, backdrop: Filter) {
        let clip = rect.to_path(0.1);
        scene.push_clip_path(&clip);
        scene.push_backdrop_layer(&clip, BlendMode::default(), opacity, None, backdrop);
        scene.set_paint(WHITE.with_alpha(0.3));
        scene.fill_rect(&rect);
        scene.pop_layer();
        scene.pop_clip();
    }

    #[test]
    fn tight_hud_siblings_serialize_in_strict_mode_and_batch_in_visible_mode() {
        // 4 adjacent hotbar slots with 4px gap: child.bbox are mutually disjoint, while their
        // +-20px (3*sigma, sigma=6.667) blur pixmap_bbox halos overlap adjacent slots.
        let mut scene = Scene::new(256, 128);
        for i in 0..4 {
            let x0 = f64::from(24 + i * 44);
            push_hud_slot(
                &mut scene,
                Rect::new(x0, 40.0, x0 + 40.0, 76.0),
                1.0,
                blur_filter(6.666666),
            );
        }
        scene.prepend_backdrop_image(crate::FRAME_BACKDROP_TEXTURE);

        let (sched_strict, storage_strict) = schedule_with_mode(
            &scene,
            BackdropOverlapMode::StrictPixmapBbox,
            SizeU16::new(512),
            Some(8),
        );
        assert_eq!(storage_strict.buffers.filter_ops.len(), 4);
        assert_eq!(
            count_filter_rounds(&sched_strict, &storage_strict),
            4,
            "strict pixmap_bbox mode must serialize siblings whose blur halos overlap"
        );

        let (sched_visible, storage_visible) = schedule_with_mode(
            &scene,
            BackdropOverlapMode::VisibleChildBbox,
            SizeU16::new(512),
            Some(8),
        );
        assert_eq!(storage_visible.buffers.filter_ops.len(), 4);
        assert_eq!(
            count_filter_rounds(&sched_visible, &storage_visible),
            1,
            "visible child.bbox mode must batch all 4 non-overlapping slots into 1 filter pass"
        );
    }

    #[test]
    fn widely_spaced_siblings_batch_even_in_strict_pixmap_bbox_mode() {
        let mut scene = Scene::new(256, 128);
        push_hud_slot(&mut scene, Rect::new(8.0, 32.0, 36.0, 68.0), 1.0, blur_filter(4.0));
        push_hud_slot(
            &mut scene,
            Rect::new(160.0, 32.0, 196.0, 68.0),
            1.0,
            blur_filter(4.0),
        );
        scene.prepend_backdrop_image(crate::FRAME_BACKDROP_TEXTURE);

        let (sched_strict, storage_strict) = schedule_with_mode(
            &scene,
            BackdropOverlapMode::StrictPixmapBbox,
            SizeU16::new(256),
            Some(8),
        );
        assert_eq!(storage_strict.buffers.filter_ops.len(), 2);
        assert_eq!(
            count_filter_rounds(&sched_strict, &storage_strict),
            1,
            "disjoint pixmap_bbox siblings must batch into 1 filter pass even in strict mode"
        );
    }

    #[test]
    fn overlapping_modal_over_hud_serializes_in_both_modes() {
        let mut scene = Scene::new(256, 256);
        push_hud_slot(
            &mut scene,
            Rect::new(20.0, 20.0, 84.0, 84.0),
            1.0,
            blur_filter(5.0),
        );
        // Modal directly overlaps the HUD card's visible child.bbox.
        push_hud_slot(
            &mut scene,
            Rect::new(48.0, 48.0, 128.0, 128.0),
            1.0,
            blur_filter(5.0),
        );
        scene.prepend_backdrop_image(crate::FRAME_BACKDROP_TEXTURE);

        for mode in [
            BackdropOverlapMode::StrictPixmapBbox,
            BackdropOverlapMode::VisibleChildBbox,
        ] {
            let (sched, storage) =
                schedule_with_mode(&scene, mode, SizeU16::new(256), Some(8));
            assert_eq!(storage.buffers.filter_ops.len(), 2);
            assert_eq!(
                count_filter_rounds(&sched, &storage),
                2,
                "genuinely overlapping modal over HUD must serialize in mode {mode:?}"
            );
        }
    }

    #[test]
    fn non_unit_opacity_backdrop_batches_capture_and_falls_back_cleanly() {
        let mut scene = Scene::new(256, 128);
        push_hud_slot(&mut scene, Rect::new(8.0, 32.0, 40.0, 64.0), 0.5, blur_filter(4.0));
        push_hud_slot(
            &mut scene,
            Rect::new(160.0, 32.0, 192.0, 64.0),
            1.0,
            blur_filter(4.0),
        );
        scene.prepend_backdrop_image(crate::FRAME_BACKDROP_TEXTURE);

        for mode in [
            BackdropOverlapMode::StrictPixmapBbox,
            BackdropOverlapMode::VisibleChildBbox,
        ] {
            let (sched, storage) =
                schedule_with_mode(&scene, mode, SizeU16::new(256), Some(8));
            assert_eq!(storage.buffers.filter_ops.len(), 2);
            assert_eq!(count_filter_rounds(&sched, &storage), 1);
        }
    }

    #[test]
    fn sibling_batching_chunks_when_atlas_page_is_full_without_adding_pages() {
        // 4 large 96x96 slots with blur padding exceed a single 192x192 page if batched all at
        // once, so batching must chunk cleanly without exceeding `max_textures = Some(3)`.
        let mut scene = Scene::new(192, 192);
        push_hud_slot(&mut scene, Rect::new(4.0, 4.0, 88.0, 88.0), 1.0, blur_filter(3.0));
        push_hud_slot(
            &mut scene,
            Rect::new(96.0, 4.0, 180.0, 88.0),
            1.0,
            blur_filter(3.0),
        );
        push_hud_slot(
            &mut scene,
            Rect::new(4.0, 96.0, 88.0, 180.0),
            1.0,
            blur_filter(3.0),
        );
        push_hud_slot(
            &mut scene,
            Rect::new(96.0, 96.0, 180.0, 180.0),
            1.0,
            blur_filter(3.0),
        );
        scene.prepend_backdrop_image(crate::FRAME_BACKDROP_TEXTURE);

        let (sched, storage) = schedule_with_mode(
            &scene,
            BackdropOverlapMode::VisibleChildBbox,
            SizeU16::new(192),
            Some(3),
        );
        assert_eq!(storage.buffers.filter_ops.len(), 4);
        let allocs = sched.intermediate_texture_requirements().allocations;
        assert!(
            allocs.texture_count() <= 3,
            "batching must never exceed max_textures=3, got {}",
            allocs.texture_count()
        );
    }
}
