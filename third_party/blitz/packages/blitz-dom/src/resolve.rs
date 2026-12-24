//! Resolve style and layout

use blitz_traits::node_id::NodeId;
use std::cell::RefCell;

use debug_timer::debug_timer;
use kurbo::{Affine, Rect};
use parley::LayoutContext;
use selectors::Element as _;
use style::dom::TDocument;
use style::values::specified::box_::DisplayInside;

#[cfg(feature = "parallel-construct")]
use rayon::prelude::*;

// FIXME: static thread_local FontCtx isn't necessarily correct in multi-document context.
// Should use thread_local crate with ThreadLocal value store in the Document.
thread_local! {
    pub(crate) static LAYOUT_CTX: RefCell<Option<Box<LayoutContext<TextBrush>>>> = const { RefCell::new(None) };
}

use taffy::{AvailableSpace, CoreStyle as _};

use crate::{
    BaseDocument,
    layout::{
        LayoutPassState,
        construct::{
            ConstructionTask, ConstructionTaskData, ConstructionTaskResult,
            ConstructionTaskResultData, LayoutChildren, build_inline_layout_into,
            collect_layout_children,
        },
        damage::{ALL_DAMAGE, CONSTRUCT_BOX, CONSTRUCT_DESCENDENT, CONSTRUCT_FC},
    },
    node::TextBrush,
};

impl BaseDocument {
    /// Restyle the tree and then relayout it
    pub fn resolve(&mut self, current_time_for_animations: f64) {
        self.resolve_with_repaint(current_time_for_animations);
    }

    /// Resolves the document and reports paint damage from the clock and style pipeline.
    /// Hosts still own invalidation from their explicit paints and external pixel updates.
    pub fn resolve_with_repaint(&mut self, current_time_for_animations: f64) -> bool {
        if TDocument::as_node(&self.root_node())
            .first_element_child()
            .is_none()
        {
            #[cfg(feature = "tracing")]
            tracing::warn!("No DOM - not resolving");
            return false;
        }

        // Process messages that have been sent to our message channel (e.g. loaded resource)
        self.handle_messages();

        // While render-blocking resources (e.g. stylesheets linked from the `<head>`) are
        // still loading, don't resolve styles or layout (matching how browsers block
        // rendering). Resolving styles before the document's stylesheets have loaded would
        // give elements computed styles based on an incomplete cascade, and a later restyle
        // (once the stylesheet loads) would treat those as genuine "before-change styles",
        // spuriously starting CSS transitions from unstyled values. See issue #689.
        //
        // `handle_messages` above must still run so that loaded resources are ingested and
        // this state can clear.
        if self.has_pending_critical_resources() {
            return false;
        }

        let clock_drives_paint = self.clock_drives_paint();
        let had_scroll_animation =
            self.scroll_animation != crate::scrolling::ScrollAnimationState::None;
        self.resolve_scroll_animation();
        let scrollbar_expired = self.prune_expired_scrollbars();

        let root_node_id = self.root_element().id;
        debug_timer!(timer, feature = "log-phase-times");

        // Apply any device changes (viewport resize, zoom, color-scheme, etc)
        // accumulated since the last resolve as a single device rebuild.
        self.flush_pending_device_changes();

        let mut phases_us = [0u32; 7];
        // we need to resolve stylist first since it will need to drive our layout bits
        let pt0 = crate::util::PerfTimer::now();
        self.resolve_stylist(current_time_for_animations);
        phases_us[0] = pt0.elapsed_us_u32();
        timer.record_time("style");

        // Non-incremental mode is "every node is damaged every frame": mark the
        // whole tree and let the same damage pipeline reconstruct and relayout
        // everything.
        if !self.incremental_layout {
            self.mark_all_damaged();
            timer.record_time("mark_all");
        }

        // Propagate damage flags (from mutation and restyles) up and down the tree
        let pt1 = crate::util::PerfTimer::now();
        self.paint_generation = self.paint_generation.wrapping_add(1).max(1);
        let damage = self.propagate_damage_flags(root_node_id);
        phases_us[1] = pt1.elapsed_us_u32();
        timer.record_time("damage");

        // Fix up tree for layout (insert anonymous blocks as necessary, etc) only when
        // box construction damage occurred (or on initial / non-incremental layout).
        let pt2 = crate::util::PerfTimer::now();
        let structural_box_changed = if !self.initial_layout_done
            || !self.incremental_layout
            || damage.intersects(CONSTRUCT_BOX | CONSTRUCT_FC | CONSTRUCT_DESCENDENT)
        {
            let changed = self.resolve_layout_children();
            #[cfg(debug_assertions)]
            self.assert_layout_parents_consistent();
            timer.record_time("construct");
            changed
        } else {
            false
        };
        phases_us[2] = pt2.elapsed_us_u32();

        let pt3 = crate::util::PerfTimer::now();
        self.resolve_deferred_tasks();
        // Flush background/mask/content images from style to dedicated storage on the
        // nodes whose style changed (queued by the style traversal and by
        // pseudo-element box construction), fetching any not-yet-loaded images.
        self.flush_pending_style_images();
        if std::mem::take(&mut self.pending_sync_image_fetches) {
            self.handle_messages();
        }
        phases_us[3] = pt3.elapsed_us_u32();
        timer.record_time("pconstruct");

        // Next we resolve layout only when layout-affecting damage occurred (or on the
        // initial layout pass / non-incremental mode). Pure paint or transform updates
        // skip Taffy layout completely.
        // Note: `RestyleDamage::RELAYOUT` is a cumulative bitmask (0b1111) that includes
        // `REPAINT` (0b0001), so we test the dedicated `ONLY_RELAYOUT` bit plus box
        // construction bits rather than `intersects(RELAYOUT)`.
        let was_initial_layout = !self.initial_layout_done;
        let needs_layout = was_initial_layout
            || !self.incremental_layout
            || damage.intersects(
                crate::layout::damage::ONLY_RELAYOUT
                    | CONSTRUCT_BOX
                    | CONSTRUCT_FC
                    | CONSTRUCT_DESCENDENT,
            );
        let needs_transforms = needs_layout
            || damage.contains(style::selector_parser::RestyleDamage::RECALCULATE_OVERFLOW);
        let needs_paint_tree = was_initial_layout
            || !self.incremental_layout
            || structural_box_changed
            || crate::layout::damage::damage_rebuilds_paint_tree(damage);
        if needs_layout {
            let pt4 = crate::util::PerfTimer::now();
            let layout_boxes_changed = self.resolve_layout();
            if was_initial_layout || layout_boxes_changed || structural_box_changed {
                self.layout_generation = self.layout_generation.wrapping_add(1).max(1);
            }
            phases_us[4] = pt4.elapsed_us_u32();
            timer.record_time("layout");
        }
        if needs_transforms {
            let pt5 = crate::util::PerfTimer::now();
            if was_initial_layout || !self.incremental_layout {
                self.nodes.bump_geometry_generation();
            }
            self.geometry_version_gen = self.geometry_version_gen.wrapping_add(1).max(1);
            // Resolve transforms (stamps per-node `geometry_version` only on updated subtrees)
            self.resolve_transforms(root_node_id);
            self.clamp_scroll_offsets_after_layout();
            phases_us[5] = pt5.elapsed_us_u32();
            timer.record_time("transform");
        }
        self.prepare_validation_message();

        // Build paint children / stacking contexts only when paint-tree topology may have changed.
        if needs_paint_tree {
            let pt6 = crate::util::PerfTimer::now();
            self.geometry_version_gen = self.geometry_version_gen.wrapping_add(1).max(1);
            self.build_paint_tree(root_node_id);
            phases_us[6] = pt6.elapsed_us_u32();
            timer.record_time("paint_tree");
        }
        if needs_layout {
            self.initial_layout_done = true;
        }
        self.last_resolve_phases_us = phases_us;

        // Clear all damage and dirty flags, walking only subtrees which are
        // marked as (potentially) containing damage.
        let doc_node_id = self.root_node().id;
        self.clear_damage_and_dirty_flags(doc_node_id);
        timer.record_time("c_damage");

        // Re-resolve the hover node from the pointer position against the fresh
        // layout. This must run *after* the damage/dirty flags are cleared
        // above, so that the restyle hint and ancestor `dirty_descendants`
        // flags set by any resulting hover change survive into the next resolve
        // pass (the clearing loop would otherwise wipe them). Any resulting
        // restyle is picked up on the next resolve pass; a redraw is requested
        // if the hovered node actually changes.
        if was_initial_layout || !damage.is_empty() || had_scroll_animation {
            self.refresh_hover();
        }

        let mut subdoc_is_animating = false;
        for &node_id in &self.sub_document_nodes {
            let node = &mut self.nodes[node_id];
            let size = node.final_layout().size;
            if let Some(mut sub_doc) = node.subdoc_mut().map(|doc| doc.inner_mut()) {
                // Set viewport
                // viewport_mut handles change detection. So we just unconditionally set the values;
                let mut sub_viewport = sub_doc.viewport_mut();
                sub_viewport.hidpi_scale = self.viewport.hidpi_scale;
                sub_viewport.zoom = self.viewport.zoom;
                sub_viewport.color_scheme = self.viewport.color_scheme;

                let viewport_scale = self.viewport.scale();
                sub_viewport.window_size = (
                    (size.width * viewport_scale) as u32,
                    (size.height * viewport_scale) as u32,
                );
                drop(sub_viewport);

                sub_doc.resolve(current_time_for_animations);

                subdoc_is_animating |= sub_doc.is_animating();
            }
        }
        self.subdoc_is_animating = subdoc_is_animating;
        timer.record_time("subdocs");

        timer.print_times(&format!("Resolve({}): ", self.id()));
        clock_drives_paint || scrollbar_expired || !damage.is_empty()
    }

    fn resolve_transforms(&mut self, node_id: NodeId) -> (Rect, bool) {
        let Some(node) = self.nodes.get(node_id) else {
            return (Rect::ZERO, false);
        };
        // Hidden subtrees retain hoisted/layout lists for restoration, but
        // their descendants may no longer have computed styles or live boxes.
        if node
            .display_style()
            .is_none_or(|display| display.inside() == DisplayInside::None)
        {
            self.nodes[node_id].cached_transform_overflow = None;
            self.nodes[node_id].geometry_version = self.geometry_version_gen;
            return (Rect::ZERO, false);
        }

        let scale = self.viewport.scale_f64();

        // Fast-path O(1) skip for undamaged subtrees whose layout box, paint version, and
        // viewport scale did not change since the last transform pass.
        let has_overflow_damage = self.nodes[node_id].damage().is_some_and(|d| {
            d.contains(style::selector_parser::RestyleDamage::RECALCULATE_OVERFLOW)
        });
        let can_reuse_cached = !has_overflow_damage
            && !self.nodes[node_id].has_damaged_descendants()
            && !self.nodes[node_id].is_anonymous();
        let layout_sig = {
            let n = &self.nodes[node_id];
            let fl = n.final_layout();
            let mut h = 0xCBF29CE484222325u64 ^ n.paint_version;
            for v in [
                fl.location.x.to_bits() as u64,
                fl.location.y.to_bits() as u64,
                fl.size.width.to_bits() as u64,
                fl.size.height.to_bits() as u64,
                fl.border.left.to_bits() as u64,
                fl.border.top.to_bits() as u64,
                fl.border.right.to_bits() as u64,
                fl.border.bottom.to_bits() as u64,
                scale.to_bits(),
            ] {
                h ^= v;
                h = h.wrapping_mul(0x100000001B3);
            }
            h
        };
        if can_reuse_cached {
            if let Some((cached_sig, cached_rect, cached_has_transform)) =
                self.nodes[node_id].cached_transform_overflow
            {
                if cached_sig == layout_sig {
                    return (cached_rect, cached_has_transform);
                }
            }
        }

        // Layout rewrites final_layout, including its untransformed overflow,
        // even for cached subtrees. Project descendant transforms back into that
        // one scroll extent on every resolve; only rebuild dirty transforms.
        let transform = if has_overflow_damage {
            self.nodes[node_id].set_transform(scale as f32)
        } else {
            self.nodes[node_id].transform().as_deref().copied()
        };
        let final_layout = self.nodes[node_id].final_layout();
        let border = final_layout.border;
        let padding_box_w = (final_layout.size.width - border.left - border.right).max(0.0);
        let padding_box_h = (final_layout.size.height - border.top - border.bottom).max(0.0);
        let is_inline_root = self.nodes[node_id]
            .flags
            .contains(crate::node::NodeFlags::IS_INLINE_ROOT);
        let parent_style = self.nodes[node_id].layout_style();
        let parent_overflow = parent_style.overflow();
        let parent_scrolls =
            parent_overflow.x.is_scroll_container() || parent_overflow.y.is_scroll_container();
        let parent_contained =
            parent_scrolls || parent_style.contain().contains_scrollable_overflow();
        drop(parent_style);

        let w = final_layout.size.width as f64 * scale;
        let h = final_layout.size.height as f64 * scale;
        let mut overflow = Rect::new(0.0, 0.0, w, h);

        let mut child_scroll_rects: smallvec::SmallVec<[Rect; 8]> = smallvec::SmallVec::new();
        let mut any_child_has_transform = false;

        let layout_children = std::mem::take(self.nodes[node_id].layout_children.get_mut());

        if let Some(ref children) = layout_children {
            for &child_id in children {
                // Out-of-flow children are laid out relative to their containing
                // block, not their DOM parent: they are visited (and their overflow
                // accounted for) via the containing block's hoisted list below.
                if self.nodes[child_id].is_out_of_flow() {
                    continue;
                }
                let (child_rect_in_self, child_has_transform) = self.resolve_transforms(child_id);
                overflow = overflow.union(child_rect_in_self);
                any_child_has_transform |= child_has_transform;
                child_scroll_rects.push(self.scroll_overflow_contribution(child_id, scale));
            }
        }
        let hoisted_children =
            std::mem::take(&mut *self.nodes[node_id].hoisted_children.borrow_mut());
        for &child_id in &hoisted_children {
            if !self.nodes.contains_key(child_id) {
                continue;
            }
            let (child_rect_in_self, child_has_transform) = self.resolve_transforms(child_id);
            overflow = overflow.union(child_rect_in_self);
            any_child_has_transform |= child_has_transform;
            child_scroll_rects.push(self.scroll_overflow_contribution(child_id, scale));
        }
        *self.nodes[node_id].hoisted_children.borrow_mut() = hoisted_children;
        for pseudo in [self.nodes[node_id].before(), self.nodes[node_id].after()] {
            let Some(pseudo) = pseudo else { continue };
            if self.nodes[pseudo].is_out_of_flow() {
                continue;
            }
            let (child_rect_in_self, child_has_transform) = self.resolve_transforms(pseudo);
            overflow = overflow.union(child_rect_in_self);
            any_child_has_transform |= child_has_transform;
            child_scroll_rects.push(self.scroll_overflow_contribution(pseudo, scale));
        }

        // CSS Overflow 3 §2.2: when a descendant carries a CSS transform, Taffy's
        // pre-transform `base_scroll_overflow` retains that child's untransformed
        // ghost box (e.g. a pin at `left: 98%; transform: translateX(-50%)`).
        // Recompute from this box's own padding box + children's transformed
        // contributions instead of unioning with the stale untransformed extent.
        let mut scroll_overflow = if any_child_has_transform && !is_inline_root {
            taffy::Rect {
                left: 0.0,
                top: 0.0,
                right: padding_box_w,
                bottom: padding_box_h,
            }
        } else {
            self.nodes[node_id].base_scroll_overflow
        };
        for rect in child_scroll_rects {
            let rect = Affine::scale(1.0 / scale).transform_rect_bbox(rect);
            if parent_scrolls && (rect.x1 <= border.left as f64 || rect.y1 <= border.top as f64) {
                continue;
            }
            // Child bounds are border-relative; CSS scroll extents start at
            // the parent's padding edge.
            scroll_overflow.left = scroll_overflow.left.min(rect.x0 as f32 - border.left);
            scroll_overflow.top = scroll_overflow.top.min(rect.y0 as f32 - border.top);
            scroll_overflow.right = scroll_overflow.right.max(rect.x1 as f32 - border.left);
            scroll_overflow.bottom = scroll_overflow.bottom.max(rect.y1 as f32 - border.top);
        }

        self.nodes[node_id]
            .final_layout_mut()
            .scrollable_overflow_rect = scroll_overflow;
        *self.nodes[node_id].scrollable_overflow_mut() = overflow;
        *self.nodes[node_id].layout_children.get_mut() = layout_children;

        let scaled_x = self.nodes[node_id].final_layout().location.x as f64 * scale;
        let scaled_y = self.nodes[node_id].final_layout().location.y as f64 * scale;

        let full = if let Some(t) = transform {
            Affine::translate((scaled_x, scaled_y)) * t
        } else {
            Affine::translate((scaled_x, scaled_y))
        };

        let result = full.transform_rect_bbox(overflow);
        let exposes_transform =
            transform.is_some() || (!parent_contained && any_child_has_transform);
        self.nodes[node_id].cached_transform_overflow =
            Some((layout_sig, result, exposes_transform));
        self.nodes[node_id].geometry_version = self.geometry_version_gen;
        if self.nodes[node_id].is_out_of_flow() {
            // Ensure any intervening stacking-context ancestor along the DOM chain
            // also invalidates its memoised `paint_bounds`.
            let geom_gen = self.geometry_version_gen;
            let mut cur = self.nodes[node_id].parent;
            let mut steps = 0usize;
            while let Some(pid) = cur {
                if steps >= 512 {
                    break;
                }
                steps += 1;
                let Some(p) = self.nodes.get_mut(pid) else {
                    break;
                };
                if p.geometry_version == geom_gen {
                    break;
                }
                p.geometry_version = geom_gen;
                cur = p.parent.or_else(|| p.shadow_host_id());
            }
        }
        (result, exposes_transform)
    }

    /// The resolved box's contribution to its parent's scroll range. A
    /// scrolling/contained box contributes its border box; visible overflow
    /// propagates. CSS transforms may extend that range, never shrink it.
    fn scroll_overflow_contribution(&self, node_id: NodeId, scale: f64) -> Rect {
        let node = &self.nodes[node_id];
        if node
            .display_style()
            .is_none_or(|display| display.inside() == DisplayInside::None)
        {
            return Rect::ZERO;
        }
        let layout = node.final_layout();
        let style = node.layout_style();
        let overflow = style.overflow();
        let contained = overflow.x.is_scroll_container()
            || overflow.y.is_scroll_container()
            || style.contain().contains_scrollable_overflow();
        let mut rect = Rect::new(
            0.0,
            0.0,
            layout.size.width as f64,
            layout.size.height as f64,
        );
        if !contained {
            if overflow.x == taffy::Overflow::Visible {
                rect.x0 = rect
                    .x0
                    .min((layout.scrollable_overflow_rect.left + layout.border.left) as f64);
                rect.x1 = rect
                    .x1
                    .max((layout.scrollable_overflow_rect.right + layout.border.left) as f64);
            }
            if overflow.y == taffy::Overflow::Visible {
                rect.y0 = rect
                    .y0
                    .min((layout.scrollable_overflow_rect.top + layout.border.top) as f64);
                rect.y1 = rect
                    .y1
                    .max((layout.scrollable_overflow_rect.bottom + layout.border.top) as f64);
            }
        }
        rect = Affine::scale(scale).transform_rect_bbox(rect);
        if let Some(transform) = node.transform().as_deref() {
            // CSS Overflow 3 §2.2: transformed elements contribute their transformed
            // bounding box to scrollable overflow, not the union with their pre-transform box.
            rect = transform.transform_rect_bbox(rect);
        }
        rect + kurbo::Vec2::new(
            layout.location.x as f64 * scale,
            layout.location.y as f64 * scale,
        )
    }

    /// Ensure that the layout_children field is populated for all nodes.
    /// Returns `true` if any node's `layout_children` list changed structurally.
    pub fn resolve_layout_children(&mut self) -> bool {
        let mut structural_changed = false;
        resolve_layout_children_recursive(self, self.root_node().id, &mut structural_changed);
        return structural_changed;

        fn resolve_layout_children_recursive(
            doc: &mut BaseDocument,
            node_id: NodeId,
            structural_changed: &mut bool,
        ) {
            // Anonymous blocks and pseudo-elements can be removed from the slab
            // between render passes. Bail out rather than panicking on a stale key.
            if doc.nodes.get(node_id).is_none() {
                return;
            }

            let mut damage = doc.nodes[node_id].damage().unwrap_or(ALL_DAMAGE);
            let _flags = doc.nodes[node_id].flags;

            if damage.intersects(CONSTRUCT_FC | CONSTRUCT_BOX) {
                //} || flags.contains(NodeFlags::IS_INLINE_ROOT) {

                // Deallocate the anonymous blocks created for this node in the
                // previous construction round. They live only in the slab, so
                // reconstructing without freeing them would leak a slab entry per
                // anonymous block per reconstruction.
                let old_anonymous_blocks = std::mem::take(&mut doc.nodes[node_id].anonymous_blocks);
                if !old_anonymous_blocks.is_empty() {
                    *structural_changed = true;
                }
                for anon_id in old_anonymous_blocks {
                    doc.deallocate_anonymous_block(anon_id);
                }

                let mut collected = LayoutChildren::default();
                collect_layout_children(doc, node_id, &mut collected);
                let layout_children = collected.children;
                if !collected.anonymous_blocks.is_empty() {
                    *structural_changed = true;
                }
                doc.nodes[node_id].anonymous_blocks = collected.anonymous_blocks;

                // Recurse into newly collected layout children
                for child_id in layout_children.iter().copied() {
                    resolve_layout_children_recursive(doc, child_id, structural_changed);
                    doc.nodes[child_id].layout_parent.set(Some(node_id));
                    if let Some(mut data) = doc.nodes[child_id]
                        .try_stylo_element_data_mut()
                        .and_then(|s| s.get_mut())
                    {
                        data.damage
                            .remove(CONSTRUCT_DESCENDENT | CONSTRUCT_FC | CONSTRUCT_BOX);
                    }
                }

                let prev_children = doc.nodes[node_id].layout_children.borrow_mut().replace(layout_children.clone());
                if prev_children.as_ref() != Some(&layout_children) {
                    *structural_changed = true;
                }
                // *doc.nodes[node_id].paint_children.borrow_mut() = Some(layout_children);

                damage.remove(CONSTRUCT_DESCENDENT | CONSTRUCT_FC | CONSTRUCT_BOX);
                damage.insert(crate::layout::damage::PAINT_TREE_DIRTY);
                // damage.insert(RestyleDamage::RELAYOUT | RestyleDamage::REPAINT);
            } else if !doc.initial_layout_done
                || !doc.incremental_layout
                || damage.contains(CONSTRUCT_DESCENDENT)
                || doc.nodes[node_id].has_damaged_descendants()
                || doc.nodes[node_id].is_anonymous()
            {
                let had_construct_descendent = damage.contains(CONSTRUCT_DESCENDENT);
                let layout_children = doc.nodes[node_id].layout_children.borrow_mut().take();
                if let Some(layout_children) = layout_children {
                    for child_id in layout_children.iter().copied() {
                        // Anonymous blocks and pseudo-elements can be removed from the
                        // slab between render passes; skip stale IDs.
                        if !doc.nodes.contains_key(child_id) {
                            continue;
                        }
                        resolve_layout_children_recursive(doc, child_id, structural_changed);
                        doc.nodes[child_id].layout_parent.set(Some(node_id));
                    }

                    *doc.nodes[node_id].layout_children.borrow_mut() = Some(layout_children);
                }

                damage.remove(CONSTRUCT_DESCENDENT);
                if had_construct_descendent {
                    damage.insert(crate::layout::damage::PAINT_TREE_DIRTY);
                }
            }

            doc.nodes[node_id].set_damage(damage);
        }
    }

    /// Every layout child must point back at its container via
    /// `layout_parent`, which `propagate_damage_flags` relies on to reach
    /// anonymous boxes.
    #[cfg(debug_assertions)]
    fn assert_layout_parents_consistent(&self) {
        use crate::node::NodeFlags;

        for (parent_id, node) in self.nodes.iter() {
            if !node.flags.contains(NodeFlags::IS_IN_DOCUMENT) {
                continue;
            }
            let Some(children) = node.layout_children.borrow().clone() else {
                continue;
            };
            for child_id in children {
                let Some(child) = self.nodes.get(child_id) else {
                    panic!("layout child {child_id:?} of {parent_id:?} is not in the slab");
                };
                debug_assert_eq!(
                    child.layout_parent.get(),
                    Some(parent_id),
                    "layout_parent of {child_id:?} does not point at its layout container {parent_id:?}"
                );
            }
        }
    }

    pub fn resolve_deferred_tasks(&mut self) {
        let mut deferred_construction_nodes = std::mem::take(&mut self.deferred_construction_nodes);

        // Deduplicate deferred tasks by node_id to avoid redundant work
        deferred_construction_nodes.sort_unstable_by_key(|task| task.node_id);
        deferred_construction_nodes.dedup_by_key(|task| task.node_id);

        #[cfg(feature = "parallel-construct")]
        let iter = deferred_construction_nodes.into_par_iter();
        #[cfg(not(feature = "parallel-construct"))]
        let iter = deferred_construction_nodes.into_iter();

        let results: Vec<ConstructionTaskResult> = iter
            .map(|task: ConstructionTask| match task.data {
                ConstructionTaskData::InlineLayout(mut layout) => {
                    #[cfg(feature = "parallel-construct")]
                    let mut layout_ctx = LAYOUT_CTX
                        .take()
                        .unwrap_or_else(|| Box::new(LayoutContext::new()));
                    #[cfg(feature = "parallel-construct")]
                    let layout_ctx_mut = &mut layout_ctx;

                    #[cfg(feature = "parallel-construct")]
                    let mut font_ctx = self
                        .thread_font_contexts
                        .get_or(|| RefCell::new(Box::new(self.font_ctx.lock().unwrap().clone())))
                        .borrow_mut();
                    #[cfg(feature = "parallel-construct")]
                    let font_ctx_mut = &mut *font_ctx;

                    #[cfg(not(feature = "parallel-construct"))]
                    let layout_ctx_mut = &mut self.layout_ctx;
                    #[cfg(not(feature = "parallel-construct"))]
                    let font_ctx_mut = &mut *self.font_ctx.lock().unwrap();

                    layout.content_widths = None;
                    build_inline_layout_into(
                        &self.nodes,
                        layout_ctx_mut,
                        font_ctx_mut,
                        &mut layout,
                        self.viewport.scale(),
                        task.node_id,
                    );

                    #[cfg(feature = "parallel-construct")]
                    {
                        LAYOUT_CTX.set(Some(layout_ctx));
                    }

                    // If layout doesn't contain any inline boxes, then it is safe to populate the content_widths
                    // cache during this parallelized stage.
                    // if layout.layout.inline_boxes().is_empty() {
                    //     layout.content_widths();
                    // }

                    ConstructionTaskResult {
                        node_id: task.node_id,
                        data: ConstructionTaskResultData::InlineLayout(layout),
                    }
                }
            })
            .collect();

        for result in results {
            match result.data {
                ConstructionTaskResultData::InlineLayout(layout) => {
                    self.nodes[result.node_id].clear_layout_cache();
                    self.nodes[result.node_id]
                        .element_data_mut()
                        .unwrap()
                        .inline_layout_data = Some(layout);
                }
            }
        }

        self.deferred_construction_nodes.clear();
    }

    /// Walk the nodes now that they're properly styled and transfer their styles to the taffy style system
    ///
    /// TODO: update taffy to use an associated type instead of slab key
    /// TODO: update taffy to support traited styles so we don't even need to rely on taffy for storage
    pub fn resolve_layout(&mut self) -> bool {
        let size = self.stylist.device().au_viewport_size();

        let available_space = taffy::Size {
            width: AvailableSpace::Definite(size.width.to_f32_px()),
            height: AvailableSpace::Definite(size.height.to_f32_px()),
        };

        let root_element_id = crate::taffy_node_id(self.root_element().id);

        // Speculative subtree relayout: when all layout damage is confined inside a single
        // already-laid-out container whose own box/style is unchanged, re-run Taffy strictly
        // on that container using its cached LayoutInput. If its outer size, baselines, margins,
        // and external overflow contribution are unchanged, all ancestors and siblings are
        // bit-exact without walking the rest of the document tree; otherwise fall back cleanly.
        #[cfg(not(feature = "writing-mode"))]
        if self.initial_layout_done && self.incremental_layout {
            if let Some(any_box_changed) = self.try_speculative_subtree_layout(self.root_element().id) {
                return any_box_changed;
            }
        }

        // println!("\n\nRESOLVE LAYOUT\n===========\n");

        let mut state = LayoutPassState::new(self);
        #[cfg(feature = "writing-mode")]
        let available_space = {
            state.layout_wm = state.layout_wm_of(crate::dom_node_id(root_element_id));
            if state.layout_wm.is_vertical() {
                available_space.transpose()
            } else {
                available_space
            }
        };
        taffy::compute_root_layout(&mut state, root_element_id, available_space);
        #[cfg(feature = "writing-mode")]
        let any_box_changed = state.physicalise_and_round_layout(root_element_id);
        #[cfg(not(feature = "writing-mode"))]
        let any_box_changed = round_layout_incremental(&mut state, root_element_id, 0.0, 0.0);

        // println!("\n\n");
        // taffy::print_tree(self, root_node_id)
        any_box_changed
    }

    /// Attempts to relayout independent self-contained undamaged containers covering all
    /// layout-damaged subtrees (up to 8 boundaries, e.g. simultaneous HUD widgets).
    /// Returns `Some(any_box_changed)` on exact hit, or `None` to fall back to full
    /// `taffy::compute_root_layout`.
    #[cfg(not(feature = "writing-mode"))]
    fn try_speculative_subtree_layout(&mut self, root_dom_id: NodeId) -> Option<bool> {
        use taffy::CacheTree;
        const MAX_BOUNDARIES: usize = 8;
        let paint_gen = self.paint_generation;

        fn is_eligible_boundary(
            doc: &BaseDocument,
            root_dom_id: NodeId,
            paint_gen: u64,
            id: NodeId,
        ) -> bool {
            if id == root_dom_id {
                return false;
            }
            let Some(node) = doc.nodes.get(id) else {
                return false;
            };
            let own_dmg = node.damage().unwrap_or_default();
            if node.is_anonymous()
                || own_dmg.intersects(CONSTRUCT_BOX | CONSTRUCT_FC)
                || node.own_layout_dirty_gen == paint_gen
                || node.last_perform_layout.is_none()
                || node.cached_round_parent_xy.is_none()
            {
                return false;
            }
            if !node.display_style().is_some_and(|d| {
                matches!(
                    d.inside(),
                    DisplayInside::Flow
                        | DisplayInside::FlowRoot
                        | DisplayInside::Flex
                        | DisplayInside::Grid
                )
            }) {
                return false;
            }
            // Out-of-flow (`position: absolute | fixed`) boxes never contribute to their
            // parent's or siblings' intrinsic/flow sizing.
            if node.is_out_of_flow() {
                return true;
            }
            // In-flow boxes must have explicit non-auto width & height and no flex/grid
            // automatic min-size dependency on child intrinsic content.
            use taffy::CoreStyle;
            let st = node.layout_style();
            let sz = st.size();
            if sz.width.is_auto() || sz.height.is_auto() {
                return false;
            }
            let ov = st.overflow();
            let clips = ov.x != taffy::Overflow::Visible && ov.y != taffy::Overflow::Visible;
            let parent_is_block = node
                .layout_parent
                .get()
                .and_then(|pid| doc.nodes.get(pid))
                .and_then(|p| p.display_style())
                .is_some_and(|d| {
                    matches!(d.inside(), DisplayInside::Flow | DisplayInside::FlowRoot)
                });
            let min_sz = st.min_size();
            let explicit_mins = !min_sz.width.is_auto() && !min_sz.height.is_auto();
            clips || parent_is_block || explicit_mins
        }

        // Recursively descend only into subtrees that actually carry layout damage
        // (`layout_dirty_gen == paint_gen`), skipping pure transform/repaint subtrees.
        fn collect_boundaries(
            doc: &BaseDocument,
            root_dom_id: NodeId,
            paint_gen: u64,
            cur: NodeId,
            depth: usize,
            out: &mut smallvec::SmallVec<[NodeId; MAX_BOUNDARIES]>,
        ) -> bool {
            if depth >= 64 || out.len() >= MAX_BOUNDARIES {
                return false;
            }
            let Some(node) = doc.nodes.get(cur) else {
                return false;
            };
            let eligible = is_eligible_boundary(doc, root_dom_id, paint_gen, cur);
            let mut damaged_children: smallvec::SmallVec<[NodeId; 8]> = smallvec::SmallVec::new();
            let child_owner = node.shadow_root_id().unwrap_or(cur);
            if let Some(owner) = doc.nodes.get(child_owner) {
                for &cid in owner.children.iter() {
                    if doc
                        .nodes
                        .get(cid)
                        .is_some_and(|c| c.layout_dirty_gen == paint_gen)
                    {
                        damaged_children.push(cid);
                    }
                }
            }
            for pseudo in [node.before(), node.after()].into_iter().flatten() {
                if doc
                    .nodes
                    .get(pseudo)
                    .is_some_and(|c| c.layout_dirty_gen == paint_gen)
                {
                    damaged_children.push(pseudo);
                }
            }

            if damaged_children.is_empty() {
                // Leaf layout damage (e.g. inline root with in-place text update) --
                // only valid if `cur` itself is an eligible boundary!
                if eligible {
                    out.push(cur);
                    return true;
                }
                return false;
            }

            // Descend unless `cur` itself had own layout/box damage or is an inline root.
            let can_descend = !node.is_anonymous()
                && !node.flags.is_inline_root()
                && node.own_layout_dirty_gen != paint_gen
                && !node
                    .damage()
                    .unwrap_or_default()
                    .intersects(CONSTRUCT_BOX | CONSTRUCT_FC);

            if can_descend {
                let mark = out.len();
                let mut all_desc_covered = true;
                for &cid in &damaged_children {
                    if !collect_boundaries(doc, root_dom_id, paint_gen, cid, depth + 1, out) {
                        all_desc_covered = false;
                        break;
                    }
                }
                if all_desc_covered && out.len() > mark {
                    return true;
                }
                out.truncate(mark);
            }

            if eligible {
                out.push(cur);
                return true;
            }
            false
        }

        let mut boundaries: smallvec::SmallVec<[NodeId; MAX_BOUNDARIES]> = smallvec::SmallVec::new();
        if !collect_boundaries(self, root_dom_id, paint_gen, root_dom_id, 0, &mut boundaries)
            || boundaries.is_empty()
        {
            return None;
        }

        // Ensure no layout-damaged descendant inside any boundary escapes to a containing block
        // outside that boundary's subtree.
        for &boundary in &boundaries {
            let mut stack: smallvec::SmallVec<[NodeId; 16]> = smallvec::smallvec![boundary];
            let mut checked = 0usize;
            while let Some(id) = stack.pop() {
                checked += 1;
                if checked > 256 {
                    return None;
                }
                let Some(n) = self.nodes.get(id) else {
                    return None;
                };
                if id != boundary && n.is_out_of_flow() {
                    let mut cb = n.oof_containing_block.get();
                    let mut inside = false;
                    let mut hops = 0usize;
                    while let Some(cb_id) = cb {
                        if cb_id == boundary {
                            inside = true;
                            break;
                        }
                        hops += 1;
                        if hops > 64 {
                            break;
                        }
                        cb = self.nodes.get(cb_id).and_then(|x| x.layout_parent.get());
                    }
                    if !inside {
                        return None;
                    }
                }
                if let Some(children) = n.layout_children.borrow().as_ref() {
                    for &cid in children.iter() {
                        if self
                            .nodes
                            .get(cid)
                            .is_some_and(|c| c.layout_dirty_gen == paint_gen)
                        {
                            stack.push(cid);
                        }
                    }
                }
            }
        }

        #[derive(Clone, Copy)]
        enum OofAxisAnchor {
            Fixed,
            Start,
            End,
        }

        struct BoundarySpec {
            boundary: NodeId,
            cached_input: taffy::LayoutInput,
            prev_output: taffy::LayoutOutput,
            parent_cum: (f32, f32),
            r_clips_overflow: bool,
            is_oof: bool,
            cb_clips_overflow: bool,
            cb_size: (f32, f32),
            oof_x_anchor: OofAxisAnchor,
            oof_y_anchor: OofAxisAnchor,
        }

        let mut boundary_specs: smallvec::SmallVec<[BoundarySpec; MAX_BOUNDARIES]> =
            smallvec::SmallVec::new();
        for &boundary in &boundaries {
            let (cached_input, prev_output) = self.nodes[boundary].last_perform_layout.clone()?;
            let parent_cum = self.nodes[boundary].cached_round_parent_xy?;
            let is_oof = self.nodes[boundary].is_out_of_flow();
            let (r_clips_overflow, cb_clips_overflow, cb_size, oof_x_anchor, oof_y_anchor) = {
                use taffy::CoreStyle;
                let st = self.nodes[boundary].layout_style();
                let ov = st.overflow();
                let clips = ov.x != taffy::Overflow::Visible && ov.y != taffy::Overflow::Visible;
                let (cb_clips, cb_sz) = self.nodes[boundary]
                    .oof_containing_block
                    .get()
                    .and_then(|cb_id| self.nodes.get(cb_id))
                    .map(|cb| {
                        let cb_ov = cb.layout_style().overflow();
                        let fl = cb.final_layout();
                        (
                            cb_ov.x != taffy::Overflow::Visible
                                && cb_ov.y != taffy::Overflow::Visible,
                            (fl.size.width, fl.size.height),
                        )
                    })
                    .unwrap_or((false, (0.0, 0.0)));
                let (x_anchor, y_anchor) = if is_oof {
                    let inset = st.inset();
                    let margin = st.margin();
                    let xa = if !margin.left.is_auto() && !margin.right.is_auto() {
                        if !inset.left.is_auto() && inset.right.is_auto() {
                            OofAxisAnchor::Start
                        } else if inset.left.is_auto() && !inset.right.is_auto() {
                            OofAxisAnchor::End
                        } else {
                            OofAxisAnchor::Fixed
                        }
                    } else {
                        OofAxisAnchor::Fixed
                    };
                    let ya = if !margin.top.is_auto() && !margin.bottom.is_auto() {
                        if !inset.top.is_auto() && inset.bottom.is_auto() {
                            OofAxisAnchor::Start
                        } else if inset.top.is_auto() && !inset.bottom.is_auto() {
                            OofAxisAnchor::End
                        } else {
                            OofAxisAnchor::Fixed
                        }
                    } else {
                        OofAxisAnchor::Fixed
                    };
                    (xa, ya)
                } else {
                    (OofAxisAnchor::Fixed, OofAxisAnchor::Fixed)
                };
                (clips, cb_clips, cb_sz, x_anchor, y_anchor)
            };
            boundary_specs.push(BoundarySpec {
                boundary,
                cached_input,
                prev_output,
                parent_cum,
                r_clips_overflow,
                is_oof,
                cb_clips_overflow,
                cb_size,
                oof_x_anchor,
                oof_y_anchor,
            });
        }

        let mut state = LayoutPassState::new(self);
        let mut any_box_changed = false;
        for spec in boundary_specs {
            let boundary = spec.boundary;
            let boundary_taffy_id = crate::taffy_node_id(boundary);
            let new_output =
                state.compute_child_layout_in_current_wm(boundary_taffy_id, spec.cached_input, None);
            state.cache_store(boundary_taffy_id, &spec.cached_input, new_output.clone());

            let overflow_stays_inside = new_output.scrollable_overflow_rect.left >= 0.0
                && new_output.scrollable_overflow_rect.top >= 0.0
                && new_output.scrollable_overflow_rect.right <= new_output.size.width
                && new_output.scrollable_overflow_rect.bottom <= new_output.size.height
                && spec.prev_output.scrollable_overflow_rect.left >= 0.0
                && spec.prev_output.scrollable_overflow_rect.top >= 0.0
                && spec.prev_output.scrollable_overflow_rect.right <= spec.prev_output.size.width
                && spec.prev_output.scrollable_overflow_rect.bottom <= spec.prev_output.size.height;

            let dx = if spec.is_oof && new_output.size.width != spec.prev_output.size.width {
                match spec.oof_x_anchor {
                    OofAxisAnchor::Start => Some(0.0f32),
                    OofAxisAnchor::End => Some(spec.prev_output.size.width - new_output.size.width),
                    OofAxisAnchor::Fixed => None,
                }
            } else {
                Some(0.0f32)
            };
            let dy = if spec.is_oof && new_output.size.height != spec.prev_output.size.height {
                match spec.oof_y_anchor {
                    OofAxisAnchor::Start => Some(0.0f32),
                    OofAxisAnchor::End => {
                        Some(spec.prev_output.size.height - new_output.size.height)
                    }
                    OofAxisAnchor::Fixed => None,
                }
            } else {
                Some(0.0f32)
            };

            let (size_ok, loc_delta) = if spec.is_oof {
                match (dx, dy) {
                    (Some(dx), Some(dy)) => {
                        let size_changed = new_output.size != spec.prev_output.size;
                        if !size_changed || spec.cb_clips_overflow {
                            (true, (dx, dy))
                        } else {
                            let ul = state.nodes[boundary].unrounded_layout();
                            let prev_x = ul.location.x;
                            let prev_y = ul.location.y;
                            let new_x = prev_x + dx;
                            let new_y = prev_y + dy;
                            let prev_in_cb = prev_x >= 0.0
                                && prev_y >= 0.0
                                && prev_x + spec.prev_output.size.width <= spec.cb_size.0
                                && prev_y + spec.prev_output.size.height <= spec.cb_size.1;
                            let new_in_cb = new_x >= 0.0
                                && new_y >= 0.0
                                && new_x + new_output.size.width <= spec.cb_size.0
                                && new_y + new_output.size.height <= spec.cb_size.1;
                            (prev_in_cb && new_in_cb, (dx, dy))
                        }
                    }
                    _ => (false, (0.0, 0.0)),
                }
            } else {
                (new_output.size == spec.prev_output.size, (0.0, 0.0))
            };

            let output_compatible = size_ok
                && (spec.is_oof
                    || (new_output.baselines == spec.prev_output.baselines
                        && new_output.top_margin == spec.prev_output.top_margin
                        && new_output.bottom_margin == spec.prev_output.bottom_margin
                        && new_output.margins_can_collapse_through
                            == spec.prev_output.margins_can_collapse_through))
                && (spec.r_clips_overflow
                    || overflow_stays_inside
                    || new_output.scrollable_overflow_rect
                        == spec.prev_output.scrollable_overflow_rect);

            if !output_compatible {
                return None;
            }

            {
                let ul = state.nodes[boundary].unrounded_layout_mut();
                if spec.is_oof && new_output.size != spec.prev_output.size {
                    ul.location.x += loc_delta.0;
                    ul.location.y += loc_delta.1;
                    ul.size = new_output.size;
                }
                ul.scrollable_overflow_rect = new_output.scrollable_overflow_rect;
            }
            if spec.is_oof && new_output.size != spec.prev_output.size {
                state.nodes[boundary].last_perform_layout =
                    Some((spec.cached_input, new_output.clone()));
            }
            any_box_changed |= round_layout_incremental(
                &mut state,
                boundary_taffy_id,
                spec.parent_cum.0,
                spec.parent_cum.1,
            );
        }

        Some(any_box_changed)
    }
}

/// Bit-exact incremental equivalent of `taffy::round_layout` that skips undamaged subtrees
/// whose cumulative offset, unrounded layout, and `paint_version` are unchanged, and reports
/// whether any node's rounded box geometry (`location`, `size`, `padding`, `border`) changed.
#[cfg(not(feature = "writing-mode"))]
fn round_layout_incremental(
    state: &mut LayoutPassState<'_>,
    node_id: taffy::NodeId,
    cumulative_x: f32,
    cumulative_y: f32,
) -> bool {
    use taffy::prelude::{RoundTree, TraversePartialTree};

    let unrounded = state.get_unrounded_layout(node_id);
    let dom_id = crate::dom_node_id(node_id);
    // Snap cumulative box edges to physical device pixels (matching Blink/Gecko/WebKit
    // HiDPI pixel snapping) rather than whole CSS pixels, preventing +/-1 device-pixel
    // rounding drift on fractional heights/line-heights at DPR > 1.
    let scale = state.viewport.scale().max(1.0);
    let snap = |v: f32| (v * scale).round() / scale;
    let round_sig = {
        let n = &state.nodes[dom_id];
        let mut h = 0xCBF29CE484222325u64 ^ n.paint_version;
        for v in [
            scale.to_bits() as u64,
            cumulative_x.to_bits() as u64,
            cumulative_y.to_bits() as u64,
            unrounded.location.x.to_bits() as u64,
            unrounded.location.y.to_bits() as u64,
            unrounded.size.width.to_bits() as u64,
            unrounded.size.height.to_bits() as u64,
            unrounded.scrollable_overflow_rect.left.to_bits() as u64,
            unrounded.scrollable_overflow_rect.top.to_bits() as u64,
            unrounded.scrollable_overflow_rect.right.to_bits() as u64,
            unrounded.scrollable_overflow_rect.bottom.to_bits() as u64,
        ] {
            h ^= v;
            h = h.wrapping_mul(0x100000001B3);
        }
        h
    };
    {
        let n = &state.nodes[dom_id];
        if !n.has_damaged_descendants()
            && !n.is_anonymous()
            && n.damage().is_none_or(|d| d.is_empty())
            && n.cached_round_sig == Some(round_sig)
        {
            return false;
        }
    }

    let mut layout = unrounded;
    let parent_x = cumulative_x;
    let parent_y = cumulative_y;
    state.nodes[dom_id].cached_round_parent_xy = Some((parent_x, parent_y));
    let cumulative_x = cumulative_x + unrounded.location.x;
    let cumulative_y = cumulative_y + unrounded.location.y;

    let rx = snap(cumulative_x);
    let ry = snap(cumulative_y);
    let r_end_x = snap(cumulative_x + unrounded.size.width);
    let r_end_y = snap(cumulative_y + unrounded.size.height);

    layout.location.x = rx - snap(parent_x);
    layout.location.y = ry - snap(parent_y);
    layout.size.width = r_end_x - rx;
    layout.size.height = r_end_y - ry;
    layout.scrollbar_size.width = snap(unrounded.scrollbar_size.width);
    layout.scrollbar_size.height = snap(unrounded.scrollbar_size.height);
    layout.border.left = snap(cumulative_x + unrounded.border.left) - rx;
    layout.border.right = r_end_x - snap(cumulative_x + unrounded.size.width - unrounded.border.right);
    layout.border.top = snap(cumulative_y + unrounded.border.top) - ry;
    layout.border.bottom = r_end_y - snap(cumulative_y + unrounded.size.height - unrounded.border.bottom);
    layout.padding.left = snap(cumulative_x + unrounded.padding.left) - rx;
    layout.padding.right = r_end_x - snap(cumulative_x + unrounded.size.width - unrounded.padding.right);
    layout.padding.top = snap(cumulative_y + unrounded.padding.top) - ry;
    layout.padding.bottom = r_end_y - snap(cumulative_y + unrounded.size.height - unrounded.padding.bottom);
    layout.scrollable_overflow_rect = taffy::Rect {
        left: snap(cumulative_x + unrounded.scrollable_overflow_rect.left) - rx,
        right: snap(cumulative_x + unrounded.scrollable_overflow_rect.right) - rx,
        top: snap(cumulative_y + unrounded.scrollable_overflow_rect.top) - ry,
        bottom: snap(cumulative_y + unrounded.scrollable_overflow_rect.bottom) - ry,
    };

    let prev = *state.nodes[dom_id].final_layout();
    let mut changed = state.nodes[dom_id].cached_round_sig.is_none()
        || prev.location != layout.location
        || prev.size != layout.size
        || prev.padding != layout.padding
        || prev.border != layout.border;

    state.set_final_layout(node_id, &layout);

    let child_count = state.child_count(node_id);
    for index in 0..child_count {
        let child = state.get_child_id(node_id, index);
        if !state.is_out_of_flow(child) {
            changed |= round_layout_incremental(state, child, cumulative_x, cumulative_y);
        }
    }
    let hoisted_count = state.hoisted_child_count(node_id);
    for index in 0..hoisted_count {
        let child = state.get_hoisted_child_id(node_id, index);
        changed |= round_layout_incremental(state, child, cumulative_x, cumulative_y);
    }

    state.nodes[dom_id].cached_round_sig = Some(round_sig);
    changed
}
