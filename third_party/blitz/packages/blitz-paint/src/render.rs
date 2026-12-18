mod background;
mod border;
mod box_shadow;
mod clip_path;
mod form_controls;
mod mask;

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use super::kurbo_css::CssBox;
use crate::color::{Color, ToColorColor};
use crate::debug_overlay::render_debug_overlay;
use crate::filters::convert_filters;
use crate::kurbo_css::NonUniformRoundedRectRadii;
use crate::layers::LayerManager;
use crate::sizing::compute_object_fit;
use crate::text::DrawTextContext;
use crate::{CustomWidgetSceneMap, SELECTION_COLOR};
use anyrender::{PaintScene, Scene};
use blitz_dom::node::{
    ListItemLayout, ListItemLayoutPosition, NodeData, RasterImageData, TextInputData,
    TextNodeData,
};
use blitz_dom::{BaseDocument, ElementData, Node, NodeId, hoisted_child_position, local_name};
use blitz_traits::devtools::DevtoolSettings;

use style::values::computed::{BorderCornerRadius, ColorOrAuto};
use style::{
    dom::TElement,
    properties::{
        ComputedValues, generated::longhands::visibility::computed_value::T as StyloVisibility,
        style_structs::Font,
    },
    values::{
        computed::{CSSPixelLength, Contain},
        specified::box_::{DisplayInside, DisplayOutside},
        specified::image::ImageRendering,
    },
};

use kurbo::{self, Affine, Insets, Point, Rect, Shape, Stroke, Vec2};
use peniko::{self, Fill, ImageData, ImageSampler};
use style::values::generics::color::GenericColor;
use taffy::Layout;

/// Map CSS Compositing and Blending Level 1 `mix-blend-mode` to `peniko::BlendMode`.
fn convert_mix_blend_mode(
    mode: style::computed_values::mix_blend_mode::T,
) -> peniko::BlendMode {
    use peniko::{BlendMode, Compose, Mix};
    use style::computed_values::mix_blend_mode::T as MixBlendMode;
    match mode {
        MixBlendMode::Normal => BlendMode::new(Mix::Normal, Compose::SrcOver),
        MixBlendMode::Multiply => BlendMode::new(Mix::Multiply, Compose::SrcOver),
        MixBlendMode::Screen => BlendMode::new(Mix::Screen, Compose::SrcOver),
        MixBlendMode::Overlay => BlendMode::new(Mix::Overlay, Compose::SrcOver),
        MixBlendMode::Darken => BlendMode::new(Mix::Darken, Compose::SrcOver),
        MixBlendMode::Lighten => BlendMode::new(Mix::Lighten, Compose::SrcOver),
        MixBlendMode::ColorDodge => BlendMode::new(Mix::ColorDodge, Compose::SrcOver),
        MixBlendMode::ColorBurn => BlendMode::new(Mix::ColorBurn, Compose::SrcOver),
        MixBlendMode::HardLight => BlendMode::new(Mix::HardLight, Compose::SrcOver),
        MixBlendMode::SoftLight => BlendMode::new(Mix::SoftLight, Compose::SrcOver),
        MixBlendMode::Difference => BlendMode::new(Mix::Difference, Compose::SrcOver),
        MixBlendMode::Exclusion => BlendMode::new(Mix::Exclusion, Compose::SrcOver),
        MixBlendMode::Hue => BlendMode::new(Mix::Hue, Compose::SrcOver),
        MixBlendMode::Saturation => BlendMode::new(Mix::Saturation, Compose::SrcOver),
        MixBlendMode::Color => BlendMode::new(Mix::Color, Compose::SrcOver),
        MixBlendMode::Luminosity => BlendMode::new(Mix::Luminosity, Compose::SrcOver),
        MixBlendMode::PlusLighter => BlendMode::new(Mix::Normal, Compose::Plus),
    }
}

/// A view of the track positions reported by taffy in physical (left-to-right /
/// top-to-bottom) order. Taffy reports tracks in logical order, which for RTL grid
/// containers is physically reversed.
#[derive(Clone, Copy)]
pub(crate) struct PhysicalTracks<'a> {
    positions: &'a [taffy::Line<f32>],
    reversed: bool,
}

impl<'a> PhysicalTracks<'a> {
    pub(crate) fn from_tracks<S: taffy::CheapCloneStr>(
        tracks: &'a taffy::DetailedGridTracksInfo<S>,
    ) -> Self {
        let positions = tracks.positions.as_slice();
        let reversed = positions
            .first()
            .zip(positions.last())
            .is_some_and(|(first, last)| first.start > last.start);
        Self {
            positions,
            reversed,
        }
    }

    fn get(self, index: usize) -> taffy::Line<f32> {
        if self.reversed {
            self.positions[self.positions.len() - 1 - index]
        } else {
            self.positions[index]
        }
    }

    /// Iterate track positions in physical order
    pub(crate) fn iter(self) -> impl ExactSizeIterator<Item = taffy::Line<f32>> + 'a {
        (0..self.positions.len()).map(move |index| self.get(index))
    }

    /// The physical start position of the first track
    pub(crate) fn origin(self) -> f32 {
        if self.positions.is_empty() {
            0.0
        } else {
            self.get(0).start
        }
    }

    /// Total distance from the start of the first track to the end of the last track
    pub(crate) fn span(self) -> f32 {
        if self.positions.is_empty() {
            0.0
        } else {
            self.get(self.positions.len() - 1).end - self.get(0).start
        }
    }
}

/// A short-lived struct which holds a bunch of parameters for rendering a scene so
/// that we don't have to pass them down as parameters
pub struct BlitzDomPainter<'dom, 'a> {
    /// Input parameters (read only) for generating the Scene
    pub(crate) dom: &'dom BaseDocument,
    pub(crate) scale: f64,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) initial_x: f64,
    pub(crate) initial_y: f64,
    /// The id of the document's root element (cached to avoid re-resolving it for every element)
    pub(crate) root_element_id: Option<NodeId>,
    /// Scrollbar hover/drag state, resolved once per scene like the root element
    #[cfg(feature = "scrollbars")]
    pub(crate) hovered_scrollbar_thumb: Option<blitz_dom::node::ScrollbarRef>,
    #[cfg(feature = "scrollbars")]
    pub(crate) scrollbar_drag_target: Option<blitz_dom::node::ScrollbarRef>,
    pub(crate) layer_manager: LayerManager,
    /// Reusable scratch allocations shared by all text layouts painted for this document.
    pub(crate) draw_text_context: RefCell<DrawTextContext>,
    /// Cached selection ranges for O(1) lookup: node_id -> (start_offset, end_offset)
    pub(crate) selection_ranges: HashMap<NodeId, (usize, usize)>,

    // Pre-computed `Scene`s for each CustomWidget
    pub(crate) custom_widget_scenes: &'a CustomWidgetSceneMap,
}

impl<'dom, 'a> BlitzDomPainter<'dom, 'a> {
    /// Create a new BlitzDomPainter for the given document
    pub fn new(
        dom: &'dom BaseDocument,
        scale: f64,
        width: u32,
        height: u32,
        initial_x: f64,
        initial_y: f64,
        custom_widget_scenes: &'a CustomWidgetSceneMap,
    ) -> Self {
        let selection_ranges: HashMap<NodeId, (usize, usize)> = dom
            .get_text_selection_ranges()
            .into_iter()
            .map(|(node_id, start, end)| (node_id, (start, end)))
            .collect();

        let layer_manager = LayerManager::default();
        let root_element_id = dom.try_root_element().map(|el| el.id);

        Self {
            dom,
            scale,
            width,
            height,
            initial_x,
            initial_y,
            root_element_id,
            #[cfg(feature = "scrollbars")]
            hovered_scrollbar_thumb: dom.hovered_scrollbar_thumb(),
            #[cfg(feature = "scrollbars")]
            scrollbar_drag_target: dom.scrollbar_drag_target(),
            layer_manager,
            draw_text_context: RefCell::new(DrawTextContext::default()),
            selection_ranges,
            custom_widget_scenes,
        }
    }

    /// Draw the current tree to current render surface
    /// Eventually we'll want the surface itself to be passed into the render function, along with things like the viewport
    ///
    /// This assumes styles are resolved and layout is complete.
    /// Make sure you do those before trying to render
    pub fn paint_scene(&self, scene: &mut (impl PaintScene + crate::SubtreeCacheHook)) {
        if self.dom.has_pending_critical_resources() {
            return;
        }

        // Simply render the document (the root element (note that this is not the same as the root node)))
        // scene.reset();
        let viewport_scroll = self.dom.as_ref().viewport_scroll();

        // A document without a root element (e.g. an empty iframe sub-document) has
        // nothing to paint.
        let Some(root_element) = self.dom.as_ref().try_root_element() else {
            return;
        };
        let root_id = root_element.id;
        let bg_width = (self.width as f32).max(root_element.final_layout().size.width);
        let bg_height = (self.height as f32).max(root_element.final_layout().size.height);

        let background_color = {
            let html_color = root_element
                .primary_styles()
                .map(|s| s.clone_background_color())
                .unwrap_or(GenericColor::TRANSPARENT_BLACK);
            if html_color == GenericColor::TRANSPARENT_BLACK {
                root_element
                    .children
                    .iter()
                    .find_map(|id| {
                        self.dom
                            .as_ref()
                            .get_node(*id)
                            .filter(|node| node.data.is_element_with_tag_name(&local_name!("body")))
                    })
                    .and_then(|body| body.primary_styles())
                    .map(|style| {
                        let current_color = style.clone_color();
                        style
                            .clone_background_color()
                            .resolve_to_absolute(&current_color)
                    })
            } else {
                let current_color = root_element.primary_styles().unwrap().clone_color();
                Some(html_color.resolve_to_absolute(&current_color))
            }
        };

        if let Some(bg_color) = background_color {
            let bg_color = bg_color.as_srgb_color();
            let rect = Rect::from_origin_size(
                (self.initial_x, self.initial_y),
                (bg_width as f64, bg_height as f64),
            );
            scene.fill(Fill::NonZero, Affine::IDENTITY, bg_color, None, &rect);
        }

        // The root clip rectangle is the viewport (in screen coordinates, with the
        // initial offset already subtracted). Elements outside of this are culled, and
        // scrollports narrow this rectangle further for their descendants.
        let viewport_clip_rect = Rect::new(0.0, 0.0, self.width as f64, self.height as f64);

        self.render_element(
            scene,
            root_id,
            Affine::translate(Vec2 {
                x: self.initial_x - (viewport_scroll.x * self.scale),
                y: self.initial_y - (viewport_scroll.y * self.scale),
            }),
            viewport_clip_rect,
        );

        for &id in self.dom.as_ref().modal_dialogs() {
            let dialog = &self.dom.as_ref().tree()[id];
            if let Some(color) = self.dom.as_ref().modal_backdrop_color(id) {
                let rect = viewport_clip_rect + Vec2::new(self.initial_x, self.initial_y);
                scene.fill(Fill::NonZero, Affine::IDENTITY, color.as_srgb_color(), None, &rect);
            }
            let origin = dialog.top_layer_origin();
            self.render_element(
                scene,
                id,
                Affine::translate((
                    self.initial_x + (f64::from(origin.x) - viewport_scroll.x) * self.scale,
                    self.initial_y + (f64::from(origin.y) - viewport_scroll.y) * self.scale,
                )),
                viewport_clip_rect,
            );
        }

        self.draw_select_popups(scene);
        self.draw_validation_message(scene);

        // Render debug overlay
        if self.dom.devtools().highlight_hover {
            if let Some(node_id) = self.dom.as_ref().get_hover_node_id() {
                render_debug_overlay(
                    scene,
                    self.dom,
                    node_id,
                    self.scale,
                    self.initial_x,
                    self.initial_y,
                );
            }
        }
        if let Some(node_id) = self.dom.devtools().highlight_node {
            // Only nodes with element data have a layout to visualise
            if self
                .dom
                .as_ref()
                .get_node(node_id)
                .is_some_and(|node| node.element_data().is_some())
            {
                render_debug_overlay(
                    scene,
                    self.dom,
                    node_id,
                    self.scale,
                    self.initial_x,
                    self.initial_y,
                );
            }
        }
    }

    /// Renders a node, but is guaranteed that the node is an element
    /// This is because the font_size is calculated from layout resolution and all text is rendered directly here, instead
    /// of a separate text stroking phase.
    ///
    /// In Blitz, text styling gets its attributes from its container element/resolved styles
    /// In other libraries, text gets its attributes from a `text` element - this is not how HTML works.
    ///
    /// Approaching rendering this way guarantees we have all the styles we need when rendering text with not having
    /// to traverse back to the parent for its styles, or needing to pass down styles
    fn render_element(
        &self,
        scene: &mut (impl PaintScene + crate::SubtreeCacheHook),
        node_id: NodeId,
        parent_style_transform: Affine,
        clip_rect: Rect,
    ) {
        let node = &self.dom.as_ref().tree()[node_id];

        // Early return if the element is hidden
        if matches!(node.taffy_display(), taffy::Display::None) {
            return;
        }

        let is_root_element = self.root_element_id == Some(node_id);
        let is_anon = node.is_anonymous();
        let has_comp_hooks = scene.compositor_hooks_enabled();
        let cache_eligible = !is_root_element
            && !is_anon
            && scene.subtree_cache_enabled()
            && !node.element_data().is_some_and(|e| {
                e.sub_doc_data().is_some()
                    || e.text_input_data().is_some()
                    || e.canvas_data().is_some_and(|c| c.texture_size.is_some())
            });

        // Fast O(1) exact clean-subtree probe BEFORE style lock, ink-bounds, or compositor setup!
        if has_comp_hooks
            && cache_eligible
            && !scene.is_resident_promoted_element(node_id.as_u64())
        {
            let layout = node.final_layout();
            let scroll = node.scroll_offset();
            let coeffs = parent_style_transform.as_coeffs();
            let probe_key = crate::SubtreeCacheKey {
                node_id: node_id.as_u64(),
                paint_version: node.paint_version,
                layout_bits: [
                    layout.location.x.to_bits(),
                    layout.location.y.to_bits(),
                    layout.size.width.to_bits(),
                    layout.size.height.to_bits(),
                ],
                scroll_bits: [scroll.x.to_bits(), scroll.y.to_bits()],
                transform_bits: [
                    coeffs[0].to_bits(),
                    coeffs[1].to_bits(),
                    coeffs[2].to_bits(),
                    coeffs[3].to_bits(),
                    coeffs[4].to_bits(),
                    coeffs[5].to_bits(),
                ],
                clip_bits: [
                    clip_rect.x0.to_bits(),
                    clip_rect.y0.to_bits(),
                    clip_rect.x1.to_bits(),
                    clip_rect.y1.to_bits(),
                ],
                bounds_bits: [0; 4],
            };
            if scene.try_replay_subtree_exact(&probe_key) {
                return;
            }
        }

        // Anonymous IFC / pseudo-element tight DamageRect tracking (never promoted standalone).
        if !is_root_element && is_anon && has_comp_hooks {
            let mut anon_ink: Option<Rect> = None;
            if let Some(styles) = node.primary_styles() {
                if styles.get_inherited_box().visibility == StyloVisibility::Visible {
                    let opacity = styles.get_effects().opacity;
                    if opacity > 0.0 {
                        let layout = node.final_layout();
                        let box_position =
                            Vec2::new(layout.location.x as f64, layout.location.y as f64)
                                * self.scale;
                        let screen_xf = Affine::translate(Vec2 {
                            x: -self.initial_x,
                            y: -self.initial_y,
                        }) * parent_style_transform
                            * Affine::translate(box_position);
                        let local_ink = self.compute_local_ink_bounds(node, &styles);
                        anon_ink = Some(local_ink);
                        let screen_ink_bbox =
                            screen_xf.transform_rect_bbox(local_ink).intersect(clip_rect);
                        let xf_c = screen_xf.as_coeffs();
                        let self_visual_key =
                            self.compute_self_visual_key_cached(scene, node, &styles);
                        scene.record_inline_damage_node_compositor(
                            node_id.as_u64(),
                            self_visual_key,
                            screen_ink_bbox,
                            [
                                xf_c[0].to_bits(),
                                xf_c[1].to_bits(),
                                xf_c[2].to_bits(),
                                xf_c[3].to_bits(),
                                xf_c[4].to_bits(),
                                xf_c[5].to_bits(),
                            ],
                            opacity.to_bits(),
                        );
                    }
                }
            }
            self.render_element_inner(scene, node_id, parent_style_transform, clip_rect, None, anon_ink);
            return;
        }

        // Start subtree checkpoint BEFORE `begin_element_compositor` when compositor hooks are
        // active so `CachedCompSubtree` captures this root element's `SeenNodeFrameInfo` too.
        let pre_comp_cp = if has_comp_hooks && cache_eligible {
            Some(scene.begin_subtree())
        } else {
            None
        };

        let mut comp_tracked = false;
        let mut precomputed_raw_screen_ink: Option<Rect> = None;
        let mut precomputed_local_ink: Option<Rect> = None;
        if !is_root_element && !is_anon && has_comp_hooks {
            if let Some(styles) = node.primary_styles() {
                if styles.get_inherited_box().visibility == StyloVisibility::Visible
                    && !node
                        .element_data()
                        .is_some_and(|el| el.normalized_input_type() == Some("hidden"))
                {
                    let effects = styles.get_effects();
                    let opacity = effects.opacity;
                    if opacity > 0.0 {
                        use style::values::specified::box_::WillChangeBits;
                        let layout = node.final_layout();
                        let box_position =
                            Vec2::new(layout.location.x as f64, layout.location.y as f64)
                                * self.scale;
                        let local_css_transform =
                            node.transform().as_deref().copied().unwrap_or_default();
                        let parent_screen_xf = Affine::translate(Vec2 {
                            x: -self.initial_x,
                            y: -self.initial_y,
                        }) * parent_style_transform;
                        let screen_xf = parent_screen_xf
                            * Affine::translate(box_position)
                            * local_css_transform;
                        let local_ink = self.compute_local_ink_bounds(node, &styles);
                        precomputed_local_ink = Some(local_ink);
                        let raw_screen_ink = screen_xf.transform_rect_bbox(local_ink);
                        precomputed_raw_screen_ink = Some(raw_screen_ink);
                        let screen_ink_bbox = raw_screen_ink.intersect(clip_rect);
                        let wc_bits = styles.get_box().will_change.bits;
                        let will_change_to = wc_bits
                            .intersects(WillChangeBits::TRANSFORM | WillChangeBits::OPACITY);
                        let has_anim = self.dom.has_active_node_animation(node_id);
                        let has_fg_filter = !effects.filter.0.is_empty();
                        let has_bg_filter = !effects.backdrop_filter.0.is_empty();
                        let has_complex_isolation = effects.mix_blend_mode
                            != style::computed_values::mix_blend_mode::T::Normal
                            || styles
                                .get_svg()
                                .mask_image
                                .0
                                .iter()
                                .any(|image| !matches!(image, style::values::generics::image::GenericImage::None));
                        let might_promote = will_change_to
                            || has_anim
                            || has_fg_filter
                            || opacity < 1.0
                            || node.transform().is_some()
                            || scene.is_resident_promoted_element(node_id.as_u64());
                        let self_visual_key =
                            self.compute_self_visual_key_cached(scene, node, &styles);
                        let (blocks_promotion, local_content_key) = if might_promote {
                            if Self::node_self_blocks_vector_layer(node, Some(&styles)) {
                                (true, 0)
                            } else {
                                let (desc_hash, desc_blocks) =
                                    self.resolve_descendants_meta_cached(scene, node_id, node);
                                if desc_blocks {
                                    (true, 0)
                                } else {
                                    let mut h = self_visual_key;
                                    h ^= node.scroll_offset().x.to_bits();
                                    h = h.wrapping_mul(0x100000001B3);
                                    h ^= node.scroll_offset().y.to_bits();
                                    h = h.wrapping_mul(0x100000001B3);
                                    h ^= desc_hash;
                                    h = h.wrapping_mul(0x100000001B3);
                                    (false, h.max(1))
                                }
                            }
                        } else {
                            (true, 0)
                        };
                        let frame_radii = [0.0_f32; 4];
                        let info = crate::ElementCompositorInfo {
                            node_id: node_id.as_u64(),
                            paint_version: node.paint_version,
                            self_visual_key,
                            local_content_key,
                            parent_transform: parent_screen_xf,
                            box_position,
                            local_css_transform,
                            border_box_size: (
                                layout.size.width as f64 * self.scale,
                                layout.size.height as f64 * self.scale,
                            ),
                            local_ink_bounds: local_ink,
                            screen_ink_bbox,
                            clip_rect,
                            border_radii: frame_radii,
                            opacity,
                            will_change_transform_or_opacity: will_change_to,
                            has_active_css_animation: has_anim,
                            has_foreground_filter: has_fg_filter,
                            has_backdrop_filter: has_bg_filter,
                            has_complex_isolation,
                            subtree_blocks_layer_promotion: blocks_promotion,
                        };
                        match scene.begin_element_compositor(&info) {
                            crate::ElementPaintAction::SkipPromotedLayer => {
                                if let Some(cp) = pre_comp_cp {
                                    scene.cancel_subtree(cp);
                                }
                                return;
                            }
                            crate::ElementPaintAction::RecordPromotedLayer {
                                layer_origin,
                                layer_size,
                            } => {
                                if let Some(cp) = pre_comp_cp {
                                    scene.cancel_subtree(cp);
                                }
                                let local_clip = Rect::new(
                                    0.0,
                                    0.0,
                                    layer_size.0 as f64,
                                    layer_size.1 as f64,
                                );
                                self.render_element_inner(
                                    scene,
                                    node_id,
                                    Affine::translate(Vec2::new(self.initial_x, self.initial_y)),
                                    local_clip,
                                    Some(layer_origin),
                                    precomputed_local_ink,
                                );
                                scene.end_element_compositor(node_id.as_u64(), true);
                                return;
                            }
                            crate::ElementPaintAction::Inline => {
                                comp_tracked = true;
                            }
                        }
                    }
                }
            }
        }

        let cache_entry = if cache_eligible {
            let layout = node.final_layout();
            let scroll = node.scroll_offset();
            let coeffs = parent_style_transform.as_coeffs();
            let screen_bbox = if let Some(raw_ink) = precomputed_raw_screen_ink {
                raw_ink
            } else {
                let box_position =
                    Vec2::new(layout.location.x as f64, layout.location.y as f64) * self.scale;
                let node_transform = parent_style_transform
                    * Affine::translate(box_position)
                    * node.transform().as_deref().copied().unwrap_or_default();
                let screen_transform = Affine::translate(Vec2 {
                    x: -self.initial_x,
                    y: -self.initial_y,
                }) * node_transform;
                let local_bounds = node
                    .primary_styles()
                    .map(|st| self.compute_local_ink_bounds(node, &st))
                    .unwrap_or_else(|| node.paint_bounds(self.scale));
                screen_transform.transform_rect_bbox(local_bounds)
            };
            let key = crate::SubtreeCacheKey {
                node_id: node_id.as_u64(),
                paint_version: node.paint_version,
                layout_bits: [
                    layout.location.x.to_bits(),
                    layout.location.y.to_bits(),
                    layout.size.width.to_bits(),
                    layout.size.height.to_bits(),
                ],
                scroll_bits: [scroll.x.to_bits(), scroll.y.to_bits()],
                transform_bits: [
                    coeffs[0].to_bits(),
                    coeffs[1].to_bits(),
                    coeffs[2].to_bits(),
                    coeffs[3].to_bits(),
                    coeffs[4].to_bits(),
                    coeffs[5].to_bits(),
                ],
                clip_bits: [
                    clip_rect.x0.to_bits(),
                    clip_rect.y0.to_bits(),
                    clip_rect.x1.to_bits(),
                    clip_rect.y1.to_bits(),
                ],
                bounds_bits: [
                    screen_bbox.x0.to_bits(),
                    screen_bbox.y0.to_bits(),
                    screen_bbox.x1.to_bits(),
                    screen_bbox.y1.to_bits(),
                ],
            };
            if let Some(cp) = pre_comp_cp {
                if scene.try_replay_subtree_translated(&key, cp) {
                    if comp_tracked {
                        scene.end_element_compositor(node_id.as_u64(), false);
                    }
                    return;
                }
                Some((key, cp))
            } else {
                if scene.try_replay_subtree(&key) {
                    if comp_tracked {
                        scene.end_element_compositor(node_id.as_u64(), false);
                    }
                    return;
                }
                Some((key, scene.begin_subtree()))
            }
        } else {
            if let Some(cp) = pre_comp_cp {
                scene.cancel_subtree(cp);
            }
            None
        };

        self.render_element_inner(scene, node_id, parent_style_transform, clip_rect, None, precomputed_local_ink);

        if let Some((key, checkpoint)) = cache_entry {
            scene.end_subtree(checkpoint, key);
        }
        if comp_tracked {
            scene.end_element_compositor(node_id.as_u64(), false);
        }
    }

    fn compute_local_ink_bounds(&self, node: &Node, styles: &ComputedValues) -> Rect {
        let layout = node.final_layout();
        let bw = layout.size.width as f64 * self.scale;
        let bh = layout.size.height as f64 * self.scale;
        let border_rect = Rect::new(0.0, 0.0, bw.max(0.0), bh.max(0.0));
        let mut bounds = if node.clips_overflow() {
            border_rect
        } else {
            node.paint_bounds(self.scale).union(border_rect)
        };

        let effects = styles.get_effects();
        for shadow in effects.box_shadow.0.iter().filter(|sh| !sh.inset) {
            let hx = shadow.base.horizontal.px() as f64 * self.scale;
            let vy = shadow.base.vertical.px() as f64 * self.scale;
            let blur = (shadow.base.blur.px() as f64).max(0.0) * self.scale;
            let spread = shadow.spread.px() as f64 * self.scale;
            let pad = (spread + blur * 3.25).max(0.0) + 1.0;
            bounds = bounds.union(border_rect.inflate(pad, pad) + Vec2::new(hx, vy));
        }

        let outline = styles.get_outline();
        match outline.outline_style {
            style::values::computed::OutlineStyle::Auto => {
                let pad = 3.0 * self.scale + 1.0;
                bounds = bounds.union(border_rect.inflate(pad, pad));
            }
            style::values::computed::OutlineStyle::BorderStyle(bs) => {
                if !matches!(
                    bs,
                    style::values::computed::BorderStyle::None
                        | style::values::computed::BorderStyle::Hidden
                ) {
                    let ow = (outline.outline_width.0.to_f64_px() * self.scale).max(0.0);
                    let oo = (outline.outline_offset.to_f64_px() * self.scale).max(0.0);
                    let pad = ow + oo + 1.0;
                    bounds = bounds.union(border_rect.inflate(pad, pad));
                }
            }
        }

        if let Some(filter) = convert_filters(&effects.filter.0) {
            let exp = filter.expansion_rect();
            bounds.x0 += exp.x0.min(0.0);
            bounds.y0 += exp.y0.min(0.0);
            bounds.x1 += exp.x1.max(0.0);
            bounds.y1 += exp.y1.max(0.0);
        }

        bounds.inflate(2.0, 2.0)
    }

    #[inline]
    fn node_self_blocks_vector_layer(node: &Node, styles: Option<&ComputedValues>) -> bool {
        if let Some(el) = node.element_data() {
            if el.sub_doc_data().is_some()
                || el.text_input_data().is_some()
                || el.canvas_data().is_some_and(|c| c.texture_size.is_some())
            {
                return true;
            }
            #[cfg(feature = "custom-widget")]
            if el.custom_widget_data().is_some() {
                return true;
            }
        }
        if let Some(st) = styles {
            if !st.get_effects().backdrop_filter.0.is_empty() {
                return true;
            }
        }
        false
    }

    fn subtree_blocks_descendants_vector_layer(&self, root_id: NodeId) -> bool {
        let root_node = &self.dom.as_ref().tree()[root_id];
        let mut stack: Vec<NodeId> = root_node
            .paint_children
            .borrow()
            .iter()
            .flatten()
            .copied()
            .collect();
        let mut visited = 0usize;
        while let Some(id) = stack.pop() {
            visited += 1;
            if visited > 512 {
                return true;
            }
            let n = &self.dom.as_ref().tree()[id];
            if matches!(n.taffy_display(), taffy::Display::None) {
                continue;
            }
            let st = n.primary_styles();
            if Self::node_self_blocks_vector_layer(n, st.as_deref().map(|v| &**v)) {
                return true;
            }
            for &cid in n.paint_children.borrow().iter().flatten() {
                stack.push(cid);
            }
        }
        false
    }

    fn compute_children_content_sig(&self, node: &Node) -> u64 {
        let mut h = 0xCBF29CE484222325u64;
        #[inline]
        fn mix(h: &mut u64, v: u64) {
            *h ^= v;
            *h = h.wrapping_mul(0x100000001B3);
        }
        mix(&mut h, self.scale.to_bits());
        for &cid in &node.children {
            let cn = &self.dom.as_ref().tree()[cid];
            if let NodeData::Text(ref t) = cn.data {
                mix(&mut h, cid.as_u64());
                mix(&mut h, cn.paint_version);
                mix(&mut h, t.content.len() as u64);
            }
        }
        for &pid in node.paint_children.borrow().iter().flatten() {
            let child = &self.dom.as_ref().tree()[pid];
            let cfl = child.final_layout();
            mix(&mut h, pid.as_u64());
            mix(
                &mut h,
                if child.is_anonymous() {
                    node.paint_version
                } else {
                    child.paint_version
                },
            );
            mix(
                &mut h,
                ((cfl.location.x.to_bits() as u64) << 32) | (cfl.location.y.to_bits() as u64),
            );
            mix(
                &mut h,
                ((cfl.size.width.to_bits() as u64) << 32) | (cfl.size.height.to_bits() as u64),
            );
            mix(&mut h, child.scroll_offset().x.to_bits());
            mix(&mut h, child.scroll_offset().y.to_bits());
        }
        h.max(1)
    }

    fn resolve_descendants_meta_cached(
        &self,
        scene: &mut impl crate::SubtreeCacheHook,
        node_id: NodeId,
        node: &Node,
    ) -> (u64, bool) {
        let pv_tag = (1u64 << 63) | node.paint_version;
        if !node.is_anonymous()
            && let Some(hit) = scene.get_cached_subtree_content_meta(node_id.as_u64(), pv_tag)
        {
            return hit;
        }
        let sig = self.compute_children_content_sig(node) & !(1u64 << 63);
        if let Some(hit) = scene.get_cached_subtree_content_meta(node_id.as_u64(), sig) {
            return hit;
        }
        let blocks = self.subtree_blocks_descendants_vector_layer(node_id);
        let ckey = if !blocks {
            let mut h = 0x9E3779B97F4A7C15u64;
            self.hash_descendants_content_cached(scene, &mut h, node);
            h.max(1)
        } else {
            0
        };
        let store_sig = if !node.is_anonymous() && node.scroll_offset().x == 0.0 && node.scroll_offset().y == 0.0 {
            pv_tag
        } else {
            sig.max(1)
        };
        scene.put_cached_subtree_content_meta(node_id.as_u64(), store_sig, ckey, blocks);
        (ckey, blocks)
    }

    fn compute_self_visual_key_cached(
        &self,
        scene: &mut impl crate::SubtreeCacheHook,
        node: &Node,
        styles: &ComputedValues,
    ) -> u64 {
        struct FnvFmtHasher(u64);
        impl FnvFmtHasher {
            #[inline]
            fn mix(&mut self, v: u64) {
                self.0 ^= v;
                self.0 = self.0.wrapping_mul(0x100000001B3);
            }
        }
        impl std::fmt::Write for FnvFmtHasher {
            #[inline]
            fn write_str(&mut self, s: &str) -> std::fmt::Result {
                for &b in s.as_bytes() {
                    self.0 ^= u64::from(b);
                    self.0 = self.0.wrapping_mul(0x100000001B3);
                }
                Ok(())
            }
        }
        use std::fmt::Write as _;

        let fl = node.final_layout();
        let mut layout_hw = FnvFmtHasher(0xCBF29CE484222325);
        for bits in [
            fl.size.width.to_bits() as u64,
            fl.size.height.to_bits() as u64,
            fl.border.left.to_bits() as u64,
            fl.border.top.to_bits() as u64,
            fl.border.right.to_bits() as u64,
            fl.border.bottom.to_bits() as u64,
            fl.padding.left.to_bits() as u64,
            fl.padding.top.to_bits() as u64,
            fl.padding.right.to_bits() as u64,
            fl.padding.bottom.to_bits() as u64,
            self.scale.to_bits(),
        ] {
            layout_hw.mix(bits);
        }
        if let Some(el) = node.element_data() {
            if let Some(ref il) = el.inline_layout_data {
                layout_hw.mix(il.text.len() as u64);
                layout_hw.mix(u64::from(il.block_offset.to_bits()));
            }
        }
        let layout_sig = layout_hw.0.max(1);
        let pure_chrome = !node.is_anonymous()
            && node.element_data().is_some_and(|e| {
                e.inline_layout_data.is_none()
                    && e.raster_image_data().is_none()
                    && e.canvas_data().is_none()
                    && e.text_input_data().is_none()
                    && e.checkbox_input_checked().is_none()
                    && e.progress_state().is_none()
                    && e.meter_state().is_none()
            })
            && !node
                .children
                .iter()
                .any(|&cid| matches!(self.dom.as_ref().tree()[cid].data, NodeData::Text(_)));
        let cache_ver = if pure_chrome {
            let mut ph = 0x517cc1b727220a95u64;
            for p in [
                std::ptr::from_ref(styles.get_background()) as u64,
                std::ptr::from_ref(styles.get_border()) as u64,
                std::ptr::from_ref(styles.get_outline()) as u64,
                std::ptr::from_ref(styles.get_effects()) as u64,
                std::ptr::from_ref(styles.get_svg()) as u64,
            ] {
                ph = (ph ^ p).wrapping_mul(0x100000001B3);
            }
            (1u64 << 63) | ph
        } else {
            node.paint_version & !(1u64 << 63)
        };
        let cacheable = !node.is_anonymous()
            && node
                .element_data()
                .is_none_or(|e| e.text_input_data().is_none() && e.canvas_data().is_none());
        if cacheable {
            if let Some(hit) =
                scene.get_cached_base_visual_key(node.id.as_u64(), cache_ver, layout_sig)
            {
                return hit;
            }
        }

        let mut hw = FnvFmtHasher(layout_sig);
        let style_ptrs = [
            std::ptr::from_ref(styles.get_background()) as usize,
            std::ptr::from_ref(styles.get_border()) as usize,
            std::ptr::from_ref(styles.get_outline()) as usize,
            std::ptr::from_ref(styles.get_font()) as usize,
            std::ptr::from_ref(styles.get_inherited_text()) as usize,
            std::ptr::from_ref(styles.get_text()) as usize,
            std::ptr::from_ref(styles.get_svg()) as usize,
        ];
        let base_style_hash = if let Some(sh) =
            scene.get_cached_style_visual_hash(node.id.as_u64(), style_ptrs)
        {
            sh
        } else {
            let mut shw = FnvFmtHasher(0x9E3779B97F4A7C15);
            let _ = write!(
                &mut shw,
                "{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}",
                styles.get_background(),
                styles.get_border(),
                styles.get_outline(),
                styles.get_font(),
                styles.get_inherited_text(),
                styles.get_text(),
                styles.get_svg(),
            );
            let sh = shw.0.max(1);
            scene.put_cached_style_visual_hash(node.id.as_u64(), style_ptrs, sh);
            sh
        };
        hw.mix(base_style_hash);
        let effects = styles.get_effects();
        if !effects.box_shadow.0.is_empty()
            || !effects.filter.0.is_empty()
            || effects.mix_blend_mode != style::computed_values::mix_blend_mode::T::Normal
        {
            let _ = write!(
                &mut hw,
                "{:?}|{:?}|{:?}",
                &effects.box_shadow,
                &effects.filter,
                &effects.mix_blend_mode,
            );
        }
        if let Some(el) = node.element_data() {
            if let Some(img) = el.raster_image_data() {
                hw.mix(img.width as u64);
                hw.mix(img.height as u64);
                hw.mix(img.data.id());
            }
            if let Some(cd) = el.canvas_data() {
                hw.mix(cd.custom_paint_source_id);
                if let Some([cw, ch]) = cd.texture_size {
                    hw.mix(((cw as u64) << 32) | (ch as u64));
                }
            }
            if let Some(ti) = el.text_input_data() {
                hw.mix(u64::from(ti.scroll_offset.to_bits()));
                let _ = write!(&mut hw, "{:?}", ti.editor.text());
            }
            if let Some(chk) = el.checkbox_input_checked() {
                hw.mix(u64::from(chk));
            }
            if let Some(progress) = el.progress_state() {
                match progress {
                    blitz_dom::node::ProgressState::Indeterminate => hw.mix(0x5052_4F47_0000_0001),
                    blitz_dom::node::ProgressState::Determinate(r) => {
                        hw.mix(0x5052_4F47_0000_0002);
                        hw.mix(r.to_bits());
                    }
                }
            }
            if let Some(meter) = el.meter_state() {
                hw.mix(0x4D45_5445_5200_0000 | (meter.region as u64));
                hw.mix(meter.ratio.to_bits());
            }
        }
        // Mix inline formatting context (`inline_layout_data`) owned directly by `node` (note:
        // CSS 2.1 anonymous block wrappers `cn.is_anonymous()` in `paint_children` are visited
        // by `render_element` and `hash_descendants_content_cached` directly with their own tight
        // ink bounding box!), plus any `display: inline` (`0x0` Taffy box) descendants inside it.
        if let Some(ref il) = node
            .element_data()
            .and_then(|el| el.inline_layout_data.as_ref())
        {
            hw.mix(il.text.len() as u64);
            let _ = hw.write_str(&il.text);
            hw.mix(u64::from(il.block_offset.to_bits()));

            let mut stack: smallvec::SmallVec<[blitz_dom::NodeId; 8]> =
                if node.is_anonymous() {
                    if let Some(dom_parent_id) = node.parent {
                        // Anonymous IFC block: inline `<span>` elements remain in `dom_parent.children`.
                        let mut s: smallvec::SmallVec<[blitz_dom::NodeId; 8]> = self.dom.as_ref().tree()
                            [dom_parent_id]
                            .children
                            .iter()
                            .copied()
                            .collect();
                        s.extend_from_slice(&node.children);
                        s
                    } else {
                        node.children.iter().copied().collect()
                    }
                } else {
                    node.children.iter().copied().collect()
                };
            while let Some(cid) = stack.pop() {
                let cn = &self.dom.as_ref().tree()[cid];
                if let Some(cel) = cn.element_data() {
                    let c_layout = cn.final_layout();
                    if cel.inline_layout_data.is_none()
                        && c_layout.size.width == 0.0
                        && c_layout.size.height == 0.0
                    {
                        if let Some(cs) = cn.primary_styles() {
                            let c_ptrs = [
                                std::ptr::from_ref(cs.get_background()) as usize,
                                std::ptr::from_ref(cs.get_border()) as usize,
                                std::ptr::from_ref(cs.get_outline()) as usize,
                                std::ptr::from_ref(cs.get_font()) as usize,
                                std::ptr::from_ref(cs.get_inherited_text()) as usize,
                                std::ptr::from_ref(cs.get_text()) as usize,
                                std::ptr::from_ref(cs.get_svg()) as usize,
                            ];
                            let c_sh = if let Some(hit) =
                                scene.get_cached_style_visual_hash(cn.id.as_u64(), c_ptrs)
                            {
                                hit
                            } else {
                                let mut c_shw = FnvFmtHasher(0x9E3779B97F4A7C15);
                                let _ = write!(
                                    &mut c_shw,
                                    "{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}",
                                    cs.get_background(),
                                    cs.get_border(),
                                    cs.get_outline(),
                                    cs.get_font(),
                                    cs.get_inherited_text(),
                                    cs.get_text(),
                                    cs.get_svg(),
                                );
                                let sh = c_shw.0.max(1);
                                scene.put_cached_style_visual_hash(cn.id.as_u64(), c_ptrs, sh);
                                sh
                            };
                            hw.mix(cn.id.as_u64());
                            hw.mix(c_sh);
                        }
                        stack.extend_from_slice(&cn.children);
                    }
                } else if let NodeData::Text(ref t) = cn.data {
                    hw.mix(t.content.len() as u64);
                    let _ = hw.write_str(&t.content);
                }
            }
        }
        for &cid in &node.children {
            let cn = &self.dom.as_ref().tree()[cid];
            if let NodeData::Text(ref t) = cn.data {
                hw.mix(t.content.len() as u64);
                let _ = hw.write_str(&t.content);
            }
        }
        let result = hw.0.max(1);
        if cacheable {
            scene.put_cached_base_visual_key(
                node.id.as_u64(),
                cache_ver,
                layout_sig,
                result,
            );
        }
        result
    }

    fn hash_descendants_content_cached(
        &self,
        scene: &mut impl crate::SubtreeCacheHook,
        h: &mut u64,
        root: &Node,
    ) {
        #[inline]
        fn mix(h: &mut u64, v: u64) {
            *h ^= v;
            *h = h.wrapping_mul(0x100000001B3);
        }
        for &cid in &root.children {
            let cn = &self.dom.as_ref().tree()[cid];
            if let NodeData::Text(ref t) = cn.data {
                mix(h, t.content.len() as u64);
                for b in t.content.as_bytes() {
                    mix(h, u64::from(*b));
                }
            }
        }
        for &pid in root.paint_children.borrow().iter().flatten() {
            let child = &self.dom.as_ref().tree()[pid];
            mix(h, pid.as_u64());
            if let Some(cstyles) = child.primary_styles() {
                mix(h, self.compute_self_visual_key_cached(scene, child, &cstyles));
                mix(h, u64::from(cstyles.get_effects().opacity.to_bits()));
            } else {
                mix(h, child.paint_version);
            }
            let cfl = child.final_layout();
            mix(h, cfl.location.x.to_bits() as u64);
            mix(h, cfl.location.y.to_bits() as u64);
            mix(h, cfl.size.width.to_bits() as u64);
            mix(h, cfl.size.height.to_bits() as u64);
            mix(h, child.scroll_offset().x.to_bits());
            mix(h, child.scroll_offset().y.to_bits());
            if let Some(xf) = child.transform() {
                for c in xf.as_coeffs() {
                    mix(h, c.to_bits());
                }
            }
            let (child_desc_hash, _) = self.resolve_descendants_meta_cached(scene, pid, child);
            mix(h, child_desc_hash);
        }
    }

    fn render_element_inner<S: PaintScene + crate::SubtreeCacheHook>(
        &self,
        scene: &mut S,
        node_id: NodeId,
        parent_style_transform: Affine,
        clip_rect: Rect,
        promoted_root_origin: Option<Vec2>,
        precomputed_local_ink: Option<Rect>,
    ) {
        let node = &self.dom.as_ref().tree()[node_id];

        // Only draw elements with a style
        let Some(styles) = node.primary_styles() else {
            return;
        };

        // Hide inputs with type=hidden
        // Implemented here rather than using the style engine for performance reasons
        if node
            .element_data()
            .is_some_and(|el| el.normalized_input_type() == Some("hidden"))
        {
            return;
        }

        // Hide elements with a visibility style other than visible
        if styles.get_inherited_box().visibility != StyloVisibility::Visible {
            return;
        }

        let effects = styles.get_effects();
        let raw_opacity = effects.opacity;
        if raw_opacity == 0.0 {
            return;
        }
        let opacity = if promoted_root_origin.is_some() {
            1.0
        } else {
            raw_opacity
        };
        let has_opacity = opacity < 1.0;
        let blend_mode = convert_mix_blend_mode(effects.mix_blend_mode);
        let has_blend_mode = blend_mode != peniko::BlendMode::default();

        // `contain: paint` (and stronger values like `strict`/`content`) clips the element's
        // contents to its padding box. Paint containment does not apply to non-atomic inlines
        // or internal table boxes other than table-cell.
        let contain_paint = styles.get_box().clone_contain().contains(Contain::PAINT) && {
            let display = styles.clone_display();
            let is_internal_table_box_other_than_cell = display.outside()
                == DisplayOutside::InternalTable
                && display.inside() != DisplayInside::TableCell;
            !display.is_inline_flow() && !is_internal_table_box_other_than_cell
        };
        let is_image = node
            .element_data()
            .is_some_and(|e| e.effective_raster_image_data().is_some() || e.effective_svg_data().is_some() || e.canvas_data().is_some_and(|c| c.texture_size.is_some()));
        let is_sub_doc = node
            .element_data()
            .and_then(|el| el.sub_doc_data())
            .is_some();
        let is_text_input = node
            .element_data()
            .and_then(|el| el.text_input_data())
            .is_some();
        // The root element's overflow is propagated to the viewport (which is clipped by the
        // window/surface bounds), so the root element must not clip its own overflow.
        let is_root_element = self.root_element_id == Some(node_id);
        let should_clip = !is_root_element
            && (is_image
                || is_sub_doc
                || is_text_input
                || contain_paint
                || node.clips_overflow());

        // Apply padding/border offset to inline root
        let taffy::Layout {
            size,
            border,
            padding,
            location,
            ..
        } = *node.final_layout();
        let box_position = Vec2::new(location.x as f64, location.y as f64) * self.scale;
        let scaled_pb = (padding + border).map(f64::from);
        let content_position = kurbo::Point {
            x: scaled_pb.left,
            y: scaled_pb.top,
        };
        let content_box_size = kurbo::Size {
            width: (size.width as f64 - scaled_pb.left - scaled_pb.right) * self.scale,
            height: (size.height as f64 - scaled_pb.top - scaled_pb.bottom) * self.scale,
        };

        // Don't render things that are out of view (include outset box-shadow, outline, filter!)
        let overflow = precomputed_local_ink.unwrap_or_else(|| self.compute_local_ink_bounds(node, &styles));
        let transform = if let Some(origin) = promoted_root_origin {
            Affine::translate(Vec2 {
                x: self.initial_x - origin.x,
                y: self.initial_y - origin.y,
            })
        } else {
            parent_style_transform
                * Affine::translate(box_position)
                * node.transform().as_deref().copied().unwrap_or_default()
        };

        let screen_transform = Affine::translate(Vec2 {
            x: -self.initial_x,
            y: -self.initial_y,
        }) * transform;
        // The resolved overflow already includes the scaled local border box.
        let screen_bbox = screen_transform.transform_rect_bbox(overflow);

        // Cull elements that fall entirely outside the current clip rectangle. In addition to
        // the viewport, `clip_rect` is narrowed by any ancestor scrollport (see below), so this
        // also culls elements scrolled out of view inside a clipping/scrolling container.
        if screen_bbox.x1 < clip_rect.x0
            || screen_bbox.x0 > clip_rect.x1
            || screen_bbox.y1 < clip_rect.y0
            || screen_bbox.y0 > clip_rect.y1
        {
            return;
        }

        // Cull elements whose transformed geometry is not representable in f32 (e.g.
        // `transform: scale(99e99)`): the renderer works in f32 and flattening such paths
        // can attempt to allocate an unbounded number of line segments.
        let f32_max = f64::from(f32::MAX);
        if !screen_bbox.is_finite()
            || [
                screen_bbox.x0,
                screen_bbox.y0,
                screen_bbox.x1,
                screen_bbox.y1,
            ]
            .iter()
            .any(|c| c.abs() > f32_max)
        {
            return;
        }

        // Optimise zero-area (/very small area) clips by not rendering at all
        let clip_area = content_box_size.width * content_box_size.height;
        let overflow_area =
            node.scrollable_overflow().width() * node.scrollable_overflow().height();
        if should_clip && clip_area < 0.01 && overflow_area < 0.01 {
            return;
        }

        #[cfg(feature = "custom-widget")]
        let custom_widget_scene = self.custom_widget_scenes.get(&(self.dom.id(), node_id));
        #[cfg(not(feature = "custom-widget"))]
        let custom_widget_scene = None;

        // Apply CSS transform property (where transforms are 2d)

        let mut cx = self.element_cx(node, *node.final_layout(), transform, custom_widget_scene);

        // If this element clips its overflow it establishes a scrollport: narrow the clip
        // rectangle passed to descendants to the visible (clipped) region so that content
        // scrolled out of view is culled rather than drawn and clipped away. The box used
        // here matches the clip applied to the content below.
        let child_clip_rect = if should_clip {
            let clip_box = if is_text_input || is_image {
                cx.frame.content_box_path()
            } else {
                cx.frame.padding_box_path()
            };
            clip_rect.intersect(screen_transform.transform_rect_bbox(clip_box.bounding_box()))
        } else {
            clip_rect
        };

        // Compute clip-path (if any) and wrap all rendering in a clip layer
        let clip_path_shape = cx.clip_path_shape();
        let has_clip_path = clip_path_shape.is_some();
        let default_clip = cx.frame.border_box_path();
        let (mut clip_path_for_layer, clip_fill) =
            clip_path_shape.unwrap_or((default_clip, Fill::NonZero));
        clip_path_for_layer.apply_affine(Affine::scale(self.scale));

        // CSS 2 `clip` property (absolutely positioned elements only). Applies to the whole of
        // the element's rendering (including outlines and shadows), so it is the outermost layer.
        let css_clip_rect = cx.css_clip_rect();
        if css_clip_rect.is_some_and(|rect| rect.is_zero_area()) {
            return;
        }
        let css_clip_layer_pushed = self.layer_manager.maybe_push_layer(
            scene,
            css_clip_rect.is_some(),
            1.0,
            Fill::NonZero,
            cx.transform,
            &css_clip_rect.unwrap_or(Rect::ZERO),
            None,
            None,
        );

        cx.draw_outset_box_shadow(scene);

        // clip-path clip ayer
        self.layer_manager.maybe_with_layer(
            scene,
            has_clip_path,
            1.0,
            clip_fill,
            cx.transform,
            &clip_path_for_layer,
            None,
            None,
            |scene| {
                // If the element has a CSS `mask`, then push an isolation layer for the
                // masked content. The mask is applied when the layer is popped below.
                let mask_layer_pushed = cx.maybe_push_css_mask_layer(scene);
                // `cx.transform` is mutated to apply scroll offsets while drawing content.
                // Save it so that the mask can be drawn untransformed by scroll offsets.
                let unscrolled_transform = cx.transform;

                let filter = convert_filters(&effects.filter.0).map(Arc::new);
                let backdrop_filter = convert_filters(&effects.backdrop_filter.0).map(Arc::new);
                let border_box_path = cx.frame.border_box_path();

                // Adjust effect layer clip by filter expansion area
                //
                // Returns a rectangle centered at the origin representing how much the filter
                // expands the processing region in each direction. The rect coordinates are:
                // - x0: negative left expansion
                // - y0: negative top expansion
                // - x1: positive right expansion
                // - y1: positive bottom expansion
                let filter_expansion_area = filter
                    .as_ref()
                    .map(|f| f.expansion_rect())
                    .unwrap_or(Rect::ZERO);

                let mut effect_layer_clip = border_box_path.bounding_box();
                effect_layer_clip.x0 += filter_expansion_area.x0;
                effect_layer_clip.y0 += filter_expansion_area.y0;
                effect_layer_clip.x1 += filter_expansion_area.x1;
                effect_layer_clip.y1 += filter_expansion_area.y1;

                let paint_box_chrome = |cx: &mut ElementCx<'_, '_>, scene: &mut _| {
                    cx.draw_background(scene);
                    cx.draw_inset_box_shadow(scene);
                    cx.draw_table_row_backgrounds(scene);
                    cx.draw_table_borders(scene);
                    cx.draw_border(scene);
                    cx.stroke_devtools(scene);
                };

                let paint_box_contents = |cx: &mut ElementCx<'_, '_>, scene: &mut S| {
                    // TODO: allow layers with opacity to be unclipped (overflow: visible)
                    let clip = if is_text_input || is_image {
                        &cx.frame.content_box_path()
                    } else {
                        &cx.frame.padding_box_path()
                    };

                    let scroll_action = if should_clip
                        && !is_image
                        && !is_sub_doc
                        && !is_text_input
                        && promoted_root_origin.is_none()
                        && scene.compositor_hooks_enabled()
                    {
                        use style::values::specified::box_::WillChangeBits;
                        let so = node.scroll_offset();
                        let box_s = styles.get_box();
                        use style::values::computed::Overflow;
                        let so_rect_probe = *node.scrollable_overflow();
                        let has_scrollable_extent = (matches!(box_s.overflow_x, Overflow::Scroll | Overflow::Auto)
                            && so_rect_probe.x1 > cx.frame.padding_box.x1 + 0.5)
                            || (matches!(box_s.overflow_y, Overflow::Scroll | Overflow::Auto)
                                && so_rect_probe.y1 > cx.frame.padding_box.y1 + 0.5);
                        let active_scroll = has_scrollable_extent
                            || self.dom.is_active_scroll_container(node_id)
                            || so.x != 0.0
                            || so.y != 0.0
                            || box_s
                                .will_change
                                .bits
                                .intersects(WillChangeBits::SCROLL)
                            || scene.is_resident_scroll_layer(node_id.as_u64());
                        if active_scroll {
                            let so_rect = *node.scrollable_overflow();
                            let scroll_ext = (
                                so_rect.x1.max(cx.frame.padding_box.x1),
                                so_rect.y1.max(cx.frame.padding_box.y1),
                            );
                            let self_blocks =
                                Self::node_self_blocks_vector_layer(node, Some(&styles));
                            let (desc_hash, desc_blocks) = if !self_blocks {
                                self.resolve_descendants_meta_cached(scene, node_id, node)
                            } else {
                                (0, true)
                            };
                            let blocks = self_blocks || desc_blocks;
                            let ckey = if !blocks {
                                let mut sh = desc_hash;
                                if node
                                    .element_data()
                                    .is_some_and(|el| el.inline_layout_data.is_some())
                                {
                                    sh ^= self.compute_self_visual_key_cached(scene, node, &styles);
                                    sh = sh.wrapping_mul(0x100000001B3);
                                }
                                sh.max(1)
                            } else {
                                0
                            };
                            let pradii = [
                                (cx.frame.border_radii.top_left.x - border.left as f64 * self.scale).max(0.0) as f32,
                                (cx.frame.border_radii.top_right.x - border.right as f64 * self.scale).max(0.0) as f32,
                                (cx.frame.border_radii.bottom_right.x - border.right as f64 * self.scale).max(0.0) as f32,
                                (cx.frame.border_radii.bottom_left.x - border.left as f64 * self.scale).max(0.0) as f32,
                            ];
                            let sinfo = crate::ScrollContentCompositorInfo {
                                node_id: node_id.as_u64(),
                                content_key: ckey,
                                unscrolled_transform: Affine::translate(Vec2 {
                                    x: -self.initial_x,
                                    y: -self.initial_y,
                                }) * cx.transform,
                                padding_clip_box: cx.frame.padding_box,
                                padding_radii: pradii,
                                ancestor_clip_rect: clip_rect,
                                scroll_offset: (so.x * self.scale, so.y * self.scale),
                                scroll_extent: scroll_ext,
                                active_scroll,
                                subtree_blocks_layer_promotion: blocks,
                            };
                            scene.begin_scroll_content_compositor(&sinfo)
                        } else {
                            crate::ElementPaintAction::Inline
                        }
                    } else {
                        crate::ElementPaintAction::Inline
                    };

                    match scroll_action {
                        crate::ElementPaintAction::SkipPromotedLayer => {}
                        crate::ElementPaintAction::RecordPromotedLayer {
                            layer_origin,
                            layer_size,
                        } => {
                            let saved_xf = cx.transform;
                            cx.transform = Affine::translate(Vec2 {
                                x: self.initial_x - layer_origin.x,
                                y: self.initial_y - layer_origin.y,
                            });
                            let full_scroll_clip = Rect::new(
                                0.0,
                                0.0,
                                layer_size.0 as f64,
                                layer_size.1 as f64,
                            );
                            cx.draw_inline_layout(scene, content_position);
                            cx.draw_marker(scene, content_position);
                            cx.draw_children(scene, cx.transform, full_scroll_clip);
                            cx.transform = saved_xf;
                            scene.end_scroll_content_compositor(node_id.as_u64(), true);
                        }
                        crate::ElementPaintAction::Inline => {
                            let so = node.scroll_offset();
                            if scene.compositor_hooks_enabled() && (so.x != 0.0 || so.y != 0.0) {
                                scene.notify_inline_scroll_fallback(
                                    node_id.as_u64(),
                                    [so.x.to_bits(), so.y.to_bits()],
                                );
                            }
                            // Clip layer if box requires clipping. Opacity set to 1.0
                            self.layer_manager.maybe_with_layer(
                                scene,
                                should_clip,
                                1.0, // opacity
                                Fill::NonZero,
                                cx.transform,
                                clip,
                                None,
                                None,
                                |scene| {
                                    // Scroll all content once in element-local coordinates.
                                    // The background and clip retain the unscrolled box.
                                    cx.transform = cx.transform * Affine::translate(Vec2 {
                                        x: -so.x * self.scale,
                                        y: -so.y * self.scale,
                                    });
                                    cx.draw_image(scene);
                                    #[cfg(feature = "svg")]
                                    cx.draw_svg(scene);
                                    if cx.element.content_image.is_none() {
                                        #[cfg(feature = "custom-widget")]
                                        cx.draw_custom_widget(scene);
                                        cx.draw_sub_document(scene);
                                        cx.draw_input(scene);
                                        cx.draw_text_input_text(scene, content_position);
                                        cx.draw_inline_layout(scene, content_position);
                                        cx.draw_marker(scene, content_position);
                                        cx.draw_children(scene, cx.transform, child_clip_rect);
                                    }
                                },
                            );
                        }
                    }

                    // Overlay scrollbars, drawn unscrolled above the
                    // clipped content.
                    #[cfg(feature = "scrollbars")]
                    {
                        cx.transform = unscrolled_transform;
                        cx.draw_scrollbars(scene, clip_rect);
                    }
                };

                if backdrop_filter.is_some() && !has_opacity && !has_blend_mode && filter.is_none() {
                    // CSS Filter Effects Level 2: `backdrop-filter` is clipped strictly to the
                    // element's rounded border-box (`border-radius`), and does not clip
                    // overflowing `overflow: visible` descendants.
                    self.layer_manager.maybe_with_layer(
                        scene,
                        true,
                        1.0,
                        Fill::NonZero,
                        cx.transform,
                        &border_box_path,
                        None,
                        backdrop_filter,
                        |scene| {
                            paint_box_chrome(&mut cx, scene);
                        },
                    );
                    paint_box_contents(&mut cx, scene);
                } else if backdrop_filter.is_some() && filter_expansion_area == Rect::ZERO {
                    // Combined `backdrop-filter` with `opacity`, `mix-blend-mode`, or non-expanding
                    // `filter`: keep the rounded `border_box_path` clip so circular/pill elements
                    // never bleed a rectangular backdrop halo.
                    self.layer_manager.maybe_with_blended_layer(
                        scene,
                        true,
                        blend_mode,
                        opacity,
                        Fill::NonZero,
                        cx.transform,
                        &border_box_path,
                        filter,
                        backdrop_filter,
                        |scene| {
                            paint_box_chrome(&mut cx, scene);
                            paint_box_contents(&mut cx, scene);
                        },
                    );
                } else {
                    // Opacity/Blend/Filter layer if box has opacity, mix-blend-mode, or a filter.
                    // Clipped to border-box (expanded by foreground filter bounds).
                    self.layer_manager.maybe_with_blended_layer(
                        scene,
                        has_opacity || has_blend_mode || filter.is_some() || backdrop_filter.is_some(),
                        blend_mode,
                        opacity,
                        Fill::NonZero,
                        cx.transform,
                        &effect_layer_clip,
                        filter,
                        backdrop_filter,
                        |scene| {
                            paint_box_chrome(&mut cx, scene);
                            paint_box_contents(&mut cx, scene);
                        },
                    );
                }

                // Apply the CSS `mask` (if any) to the content drawn above
                cx.transform = unscrolled_transform;
                cx.maybe_pop_css_mask_layer(scene, mask_layer_pushed);
            },
        );

        // Outlines paint over the element's border/content. Auto focus rings
        // include an inner dark stroke, which the author background must not cover.
        cx.draw_outline(scene);

        self.layer_manager
            .maybe_pop_layer(scene, css_clip_layer_pushed);
    }

    fn render_node(
        &self,
        scene: &mut (impl PaintScene + crate::SubtreeCacheHook),
        node_id: NodeId,
        parent_style_transform: Affine,
        clip_rect: Rect,
    ) {
        let node = &self.dom.as_ref().tree()[node_id];

        match &node.data {
            NodeData::Element(_) | NodeData::AnonymousBlock(_) => {
                self.render_element(scene, node_id, parent_style_transform, clip_rect)
            }
            NodeData::Text(TextNodeData { .. }) => {
                // Text nodes should never be rendered directly
                // (they should always be rendered as part of an inline layout)
                // unreachable!()
            }
            NodeData::Document(_) | NodeData::DocumentFragment(_) => {}
            // NodeData::Doctype => {}
            NodeData::Comment { .. } => {} // NodeData::ProcessingInstruction { .. } => {}
        }
    }

    fn element_cx(
        &'dom self,
        node: &'dom Node,
        layout: Layout,
        transform: Affine,
        custom_widget_scene: Option<&'a Scene>,
    ) -> ElementCx<'dom, 'a> {
        let style = node
            .stylo_element_data()
            .primary_styles()
            .as_ref()
            .map(|styles| (*styles).clone())
            .unwrap_or_else(|| {
                ComputedValues::initial_values_with_font_override(Font::initial_values()).to_arc()
            });

        let scale = self.scale;

        // todo: maybe cache this so we don't need to constantly be figuring it out
        // It is quite a bit of math to calculate during render/traverse
        // Also! we can cache the bezpaths themselves, saving us a bunch of work
        let frame = create_css_rect(&style, &layout, scale);

        let element = node.element_data().unwrap();

        ElementCx {
            context: self,
            frame,
            scale,
            style,
            node,
            element,
            transform,
            #[cfg(feature = "svg")]
            svg: element.effective_svg_data(),
            text_input: element.text_input_data(),
            list_item: element.list_item_data.as_deref(),
            devtools: self.dom.devtools(),
            custom_widget_scene,
        }
    }
}

fn to_image_quality(image_rendering: ImageRendering) -> peniko::ImageQuality {
    match image_rendering {
        ImageRendering::Auto => peniko::ImageQuality::Medium,
        ImageRendering::CrispEdges => peniko::ImageQuality::Low,
        ImageRendering::Pixelated => peniko::ImageQuality::Low,
    }
}

/// Ensure that the `resized_image` field has a correctly sized image
fn to_peniko_image(image: &RasterImageData, quality: peniko::ImageQuality) -> peniko::ImageBrush {
    peniko::ImageBrush {
        image: ImageData {
            data: image.data.clone(),
            format: peniko::ImageFormat::Rgba8,
            width: image.width,
            height: image.height,
            alpha_type: peniko::ImageAlphaType::Alpha,
        },
        sampler: ImageSampler {
            x_extend: peniko::Extend::Repeat,
            y_extend: peniko::Extend::Repeat,
            quality,
            alpha: 1.0,
        },
    }
}

/// A context of loaded and hot data to draw the element from
struct ElementCx<'dom, 'a> {
    context: &'dom BlitzDomPainter<'dom, 'a>,
    frame: CssBox,
    style: style::servo_arc::Arc<ComputedValues>,
    scale: f64,
    node: &'dom Node,
    element: &'dom ElementData,
    transform: Affine,
    #[cfg(feature = "svg")]
    svg: Option<&'dom usvg::Tree>,
    text_input: Option<&'dom TextInputData>,
    list_item: Option<&'dom ListItemLayout>,
    devtools: &'dom DevtoolSettings,
    #[cfg_attr(not(feature = "custom-widget"), expect(unused))]
    custom_widget_scene: Option<&'a Scene>,
}

/// Converts parley BoundingBox into peniko Rect
fn convert_rect(rect: &parley::BoundingBox) -> kurbo::Rect {
    peniko::kurbo::Rect::new(rect.x0, rect.y0, rect.x1, rect.y1)
}

impl ElementCx<'_, '_> {
    /// Paint overlay scrollbar thumbs for scroll containers: `overflow:
    /// scroll`, or `auto` when the content overflows (never `hidden`/`clip`,
    /// which scroll only programmatically). Thumbs appear on scroll and fade
    /// out after a delay ([`BaseDocument::scrollbar_opacity`]); never-scrolled
    /// containers paint nothing, keeping thumbs out of static reftest
    /// screenshots.
    ///
    /// Geometry comes from [`Node::scrollbar_thumb`], shared with the
    /// thumb-drag hit testing in blitz-dom.
    #[cfg(feature = "scrollbars")]
    fn draw_scrollbars(
        &self,
        scene: &mut (impl PaintScene + crate::SubtreeCacheHook),
        clip_rect: Rect,
    ) {
        // css-scrollbars-1 scrollbar-color: author thumb/track colors
        use blitz_dom::node::{ScrollbarColor, ScrollbarRef};
        use taffy::AbsoluteAxis;
        let (custom_thumb, custom_track) = match self.node.scrollbar_color() {
            ScrollbarColor::Auto => (None, None),
            ScrollbarColor::Colors { thumb, track } => {
                (Some(thumb.as_srgb_color()), Some(track.as_srgb_color()))
            }
        };

        let drag_target = self.context.scrollbar_drag_target;
        let hovered_thumb = self.context.hovered_scrollbar_thumb;

        // scrollbar-color doesn't affect overlay visibility: persistence is
        // UA policy, not author styling.
        let node_id = self.node.id;
        let opacity = self.context.dom.scrollbar_opacity(node_id);
        if opacity == 0.0 {
            return;
        }

        // Default thumb palette for the used color scheme; thumbs paint as
        // fill plus a thin contrast stroke so they read over same-colored
        // content.
        let dark_scheme =
            self.context.dom.viewport().color_scheme == blitz_traits::shell::ColorScheme::Dark;
        let (thumb_rest, thumb_hover, thumb_active, stroke_color) = if dark_scheme {
            (
                Color::from_rgba8(214, 214, 214, 178),
                Color::from_rgba8(190, 190, 190, 222),
                Color::from_rgba8(172, 172, 172, 255),
                Color::from_rgba8(0, 0, 0, 102),
            )
        } else {
            (
                Color::from_rgba8(128, 128, 128, 178),
                Color::from_rgba8(152, 152, 152, 222),
                Color::from_rgba8(170, 170, 170, 255),
                Color::from_rgba8(255, 255, 255, 102),
            )
        };

        // Chromium's hovered/pressed scrollbar contrast ratios.
        const HOVER_CONTRAST: f32 = 1.8;
        const ACTIVE_CONTRAST: f32 = 1.3;

        let mut sb_local_union: Option<Rect> = None;
        let mut sb_key = 0xCBF29CE484222325u64 ^ u64::from(opacity.to_bits());
        let sb_mix = |h: &mut u64, v: u64| {
            *h ^= v;
            *h = h.wrapping_mul(0x100000001B3);
        };
        sb_mix(&mut sb_key, u64::from(dark_scheme));

        for axis in [AbsoluteAxis::Vertical, AbsoluteAxis::Horizontal] {
            if !self.node.wants_scrollbar(axis) {
                continue;
            }
            let Some(thumb) = self.node.scrollbar_thumb(axis) else {
                continue;
            };

            let rect = thumb.scale_from_origin(self.scale);

            let this = ScrollbarRef { node_id, axis };
            let is_active = drag_target == Some(this);
            let is_hovered = hovered_thumb == Some(this);
            let track_highlighted = self.context.dom.scrollbar_track_expanded(this);
            let track_color = custom_track.or_else(|| {
                track_highlighted.then(|| thumb_rest.multiply_alpha(0.3))
            });
            if let Some(track_color) = track_color {
                let track_rect = self.node.scrollbar_track(axis, thumb).scale_from_origin(self.scale);
                scene.fill(
                    Fill::NonZero,
                    self.transform,
                    track_color.multiply_alpha(opacity),
                    None,
                    &track_rect,
                );
            }

            let color = match custom_thumb {
                Some(base) if is_active => crate::color::blend_for_contrast(base, ACTIVE_CONTRAST),
                Some(base) if is_hovered => crate::color::blend_for_contrast(base, HOVER_CONTRAST),
                Some(base) => base,
                None if is_active => thumb_active,
                None if is_hovered => thumb_hover,
                None => thumb_rest,
            };
            let radius = match axis {
                AbsoluteAxis::Horizontal => rect.height() / 2.0,
                AbsoluteAxis::Vertical => rect.width() / 2.0,
            };
            scene.fill(
                Fill::NonZero,
                self.transform,
                color.multiply_alpha(opacity),
                None,
                &rect.to_rounded_rect(radius),
            );
            // Contrast stroke, default thumbs only: an author-specified
            // scrollbar-color is rendered exactly as given.
            if custom_thumb.is_none() {
                let stroke_width = self.scale;
                let stroke_rect = rect.inset(-stroke_width / 2.0);
                scene.stroke(
                    &Stroke::new(stroke_width),
                    self.transform,
                    stroke_color.multiply_alpha(opacity),
                    None,
                    &stroke_rect.to_rounded_rect(radius - stroke_width / 2.0),
                );
            }

            if scene.compositor_hooks_enabled() {
                let pad = 2.0 * self.scale.max(1.0);
                let axis_box = if track_color.is_some() {
                    let full_track =
                        self.node.scrollbar_track(axis, thumb).scale_from_origin(self.scale);
                    full_track.union(rect).inflate(pad, pad)
                } else {
                    rect.inflate(pad, pad)
                };
                sb_local_union = Some(match sb_local_union {
                    Some(prev) => prev.union(axis_box),
                    None => axis_box,
                });
                sb_mix(&mut sb_key, u64::from(matches!(axis, AbsoluteAxis::Horizontal)) + 1);
                for b in [rect.x0.to_bits(), rect.y0.to_bits(), rect.x1.to_bits(), rect.y1.to_bits()] {
                    sb_mix(&mut sb_key, b);
                }
                sb_mix(
                    &mut sb_key,
                    (u64::from(is_active) << 2)
                        | (u64::from(is_hovered) << 1)
                        | u64::from(track_highlighted),
                );
                for ch in color.components {
                    sb_mix(&mut sb_key, u64::from(ch.to_bits()));
                }
            }
        }

        if scene.compositor_hooks_enabled() {
            if let Some(local_box) = sb_local_union {
                let screen_xf = Affine::translate(Vec2::new(
                    -self.context.initial_x,
                    -self.context.initial_y,
                )) * self.transform;
                let sb_screen = screen_xf.transform_rect_bbox(local_box).intersect(clip_rect);
                if sb_screen.width() > 0.0 && sb_screen.height() > 0.0 {
                    scene.record_overlay_scrollbar_compositor(
                        node_id.as_u64(),
                        sb_key.max(1),
                        sb_screen,
                    );
                }
            }
        }
    }

    fn draw_inline_layout(&self, scene: &mut impl PaintScene, pos: Point) {
        if self.node.flags.is_inline_root() {
            let text_layout = self.element
                .inline_layout_data
                .as_ref()
                .unwrap_or_else(|| {
                    panic!("Tried to render node marked as inline root that does not have an inline layout: {:?}", self.node);
                });

            let pos = Point {
                x: pos.x,
                y: pos.y + text_layout.block_offset as f64,
            };
            let transform =
                self.transform * Affine::translate((pos.x * self.scale, pos.y * self.scale));
            let layout_scale = f64::from(text_layout.layout.scale()).max(1e-6);
            let layout_transform = transform * Affine::scale(self.scale / layout_scale);

            // Render inline element backgrounds and borders (e.g. `<mark>`, `<span style="background: ...; padding: ...; border-radius: ...">`)
            // behind the text and selection highlight.
            crate::text::draw_inline_backgrounds(
                scene,
                text_layout.layout.lines(),
                self.context.dom,
                layout_transform,
                layout_scale,
                self.node.id,
            );

            // Render text selection highlight (if any) using cached selection ranges
            if let Some(&(sel_start, sel_end)) = self.context.selection_ranges.get(&self.node.id) {
                crate::text::draw_text_selection(
                    scene,
                    &text_layout.layout,
                    layout_transform,
                    sel_start,
                    sel_end,
                );
            }

            // Render text
            let mut draw_text_context = self.context.draw_text_context.borrow_mut();
            crate::text::stroke_text(
                scene,
                text_layout.layout.lines(),
                self.context.dom,
                transform,
                self.scale,
                layout_scale,
                self.node.id,
                &mut draw_text_context,
            );
        }
    }

    fn draw_text_input_text(&self, scene: &mut impl PaintScene, pos: Point) {
        // Render the text in text inputs
        if let Some(input_data) = self.text_input {
            let is_empty = input_data.editor.raw_text().is_empty();
            let active_width = if is_empty {
                input_data
                    .placeholder_layout
                    .as_deref()
                    .map(|l| l.width())
                    .unwrap_or(0.0)
            } else {
                input_data
                    .editor
                    .try_layout()
                    .map(|l| l.width())
                    .unwrap_or(0.0)
            };
            // For single-line inputs, vertically center the text and apply horizontal `text-align`.
            let y_offset = self.node.text_input_v_centering_offset(self.scale);
            let x_offset = self
                .node
                .text_input_h_alignment_offset(self.scale, active_width);
            let pos = Point {
                x: pos.x + x_offset,
                y: pos.y + y_offset,
            };

            // Apply the scroll offset (stored in CSS pixels, scaled here to device pixels) so
            // that the caret stays visible. Single-line inputs scroll horizontally; multi-line
            // inputs scroll vertically.
            let scroll_offset = input_data.scroll_offset as f64 * self.scale;
            let (scroll_x, scroll_y) = if input_data.is_multiline {
                (0.0, scroll_offset)
            } else {
                (scroll_offset, 0.0)
            };

            let transform = self.transform
                * Affine::translate((pos.x * self.scale - scroll_x, pos.y * self.scale - scroll_y));

            let stepper = self.node.number_stepper_rect();
            if let Some(stepper) = stepper {
                let mut clip = self.frame.content_box;
                clip.x1 = stepper.x0 * self.scale;
                scene.push_clip_layer(Fill::NonZero, self.transform, &clip);
            }
            if is_empty
                && let Some(placeholder) = input_data.placeholder_layout.as_deref()
            {
                let placeholder_color = if let Some((color, opacity)) =
                    self.context.dom.placeholder_color(self.node.id)
                {
                    let c = color.as_srgb_color();
                    c.with_alpha(c.components[3] * opacity)
                } else {
                    let c = self.style.get_inherited_text().color.as_srgb_color();
                    c.with_alpha(c.components[3] * 0.54)
                };
                for line in placeholder.lines() {
                    for item in line.items() {
                        let parley::PositionedLayoutItem::GlyphRun(glyphs) = item else {
                            continue;
                        };
                        let run = glyphs.run();
                        scene.draw_glyphs(
                            run.font(),
                            run.font_size(),
                            true,
                            bytemuck::cast_slice(run.normalized_coords()),
                            Vec2::ZERO,
                            Fill::NonZero,
                            &anyrender::Paint::from(placeholder_color),
                            1.0,
                            transform,
                            None,
                            glyphs.positioned_glyphs().map(|glyph| anyrender::Glyph {
                                id: glyph.id as _,
                                x: glyph.x,
                                y: glyph.y,
                            }),
                        );
                    }
                }
            }
            if self.node.is_focussed() {
                // Render selection/caret
                for (rect, _line_idx) in input_data.editor.selection_geometry().iter() {
                    scene.fill(
                        Fill::NonZero,
                        transform,
                        SELECTION_COLOR,
                        None,
                        &convert_rect(rect),
                    );
                }
                if let Some(cursor) = input_data.editor.cursor_geometry(1.5) {
                    let color = self.style.get_inherited_text().color;
                    let caret_color = match &self.style.get_inherited_ui().caret_color.0 {
                        ColorOrAuto::Auto => color,
                        ColorOrAuto::Color(caret_color) => caret_color.resolve_to_absolute(&color),
                    };

                    scene.fill(
                        Fill::NonZero,
                        transform,
                        caret_color.as_srgb_color(),
                        None,
                        &convert_rect(&cursor),
                    );
                };
            }

            // Render text
            if !is_empty {
                let editor_layout = input_data.editor.try_layout().unwrap();
                let mut draw_text_context = self.context.draw_text_context.borrow_mut();
                crate::text::stroke_text(
                    scene,
                    editor_layout.lines(),
                    self.context.dom,
                    transform,
                    self.scale,
                    f64::from(editor_layout.scale()),
                    self.node.id,
                    &mut draw_text_context,
                );
            }
            if self.node.is_focussed() {
                // Selected text uses the native highlight foreground independently
                // of the author's normal input color.
                for (rect, _) in input_data.editor.selection_geometry().iter() {
                    scene.push_clip_layer(Fill::NonZero, transform, &convert_rect(rect));
                    for line in input_data.editor.try_layout().unwrap().lines() {
                        for item in line.items() {
                            let parley::PositionedLayoutItem::GlyphRun(glyphs) = item else { continue; };
                            let run = glyphs.run();
                            scene.draw_glyphs(
                                run.font(), run.font_size(), crate::text::should_hint_glyphs(Vec2::ZERO),
                                bytemuck::cast_slice(run.normalized_coords()), Vec2::ZERO,
                                Fill::NonZero, &anyrender::Paint::from(Color::WHITE), 1.0,
                                transform, None,
                                glyphs.positioned_glyphs().map(|glyph| anyrender::Glyph {
                                    id: glyph.id as _, x: glyph.x, y: glyph.y,
                                }),
                            );
                        }
                    }
                    scene.pop_layer();
                }
            }
            if stepper.is_some() { scene.pop_layer(); }
        }
    }

    fn draw_marker(&self, scene: &mut impl PaintScene, _pos: Point) {
        if let Some(ListItemLayout {
            position: ListItemLayoutPosition::Outside(layout),
            ..
        }) = self.list_item
            && let Some(rect) = self.node.outside_list_marker_rect()
        {
            let transform =
                self.transform * Affine::translate((rect.x0 * self.scale, rect.y0 * self.scale));

            let mut draw_text_context = self.context.draw_text_context.borrow_mut();
            crate::text::stroke_text(
                scene,
                layout.lines(),
                self.context.dom,
                transform,
                self.scale,
                f64::from(layout.scale()),
                self.node.id,
                &mut draw_text_context,
            );
        }
    }

    fn draw_reparented_child(
        &self,
        scene: &mut (impl PaintScene + crate::SubtreeCacheHook),
        id: NodeId,
        position: taffy::Point<f32>,
        parent_transform: Affine,
        mut clip_rect: Rect,
    ) {
        let child = &self.node.tree()[id];
        let child_transform = parent_transform.pre_translate(Vec2::new(
            position.x as f64 * self.scale,
            position.y as f64 * self.scale,
        ));
        let viewport_offset = Affine::translate((-self.context.initial_x, -self.context.initial_y));
        let location = child.final_layout().location;
        let child_viewport_transform = viewport_offset
            * child_transform
            * Affine::translate((location.x as f64 * self.scale, location.y as f64 * self.scale))
            * child.transform().as_deref().copied().unwrap_or_default();
        let bounds = child_viewport_transform.transform_rect_bbox(child.paint_bounds(self.scale));
        let mut pushed = 0;
        for (ancestor, origin) in child.skipped_overflow_clips(self.node.id) {
            let Some(styles) = ancestor.primary_styles() else {
                continue;
            };
            let path = create_css_rect(&styles, ancestor.final_layout(), self.scale)
                .padding_box_path();
            let transform = parent_transform.pre_translate(Vec2::new(
                origin.x as f64 * self.scale,
                origin.y as f64 * self.scale,
            ));
            let clip = (viewport_offset * transform).transform_rect_bbox(path.bounding_box());
            clip_rect = clip_rect.intersect(clip);
            if clip_rect.intersect(bounds).is_zero_area() {
                break;
            }
            pushed += usize::from(self.layer_manager.maybe_push_layer(
                scene, true, 1.0, Fill::NonZero, transform, &path, None, None,
            ));
        }

        if !clip_rect.intersect(bounds).is_zero_area() {
            self.render_node(scene, id, child_transform, clip_rect);
        }
        for _ in 0..pushed {
            self.layer_manager.maybe_pop_layer(scene, true);
        }
    }

    fn draw_children(
        &self,
        scene: &mut (impl PaintScene + crate::SubtreeCacheHook),
        parent_style_transform: Affine,
        clip_rect: Rect,
    ) {
        // Negative z_index hoisted nodes

        if let Some(hoisted) = &self.node.stacking_context {
            for hoisted_child in hoisted.neg_z_hoisted_children() {
                self.draw_reparented_child(
                    scene,
                    hoisted_child.node_id,
                    hoisted_child.position(self.node.tree(), self.node.id),
                    parent_style_transform,
                    clip_rect,
                );
            }
        }

        // Regular children
        if let Some(children) = &*self.node.paint_children.borrow() {
            for child_id in children {
                let child = &self.context.dom.as_ref().tree()[*child_id];
                if child.taffy_position().is_out_of_flow() {
                    self.draw_reparented_child(
                        scene, *child_id,
                        hoisted_child_position(self.node.tree(), self.node.id, *child_id),
                        parent_style_transform, clip_rect,
                    );
                } else {
                    self.render_node(scene, *child_id, parent_style_transform, clip_rect);
                }
            }
        }

        // Positive z_index hoisted nodes
        if let Some(hoisted) = &self.node.stacking_context {
            for hoisted_child in hoisted.pos_z_hoisted_children() {
                self.draw_reparented_child(
                    scene,
                    hoisted_child.node_id,
                    hoisted_child.position(self.node.tree(), self.node.id),
                    parent_style_transform,
                    clip_rect,
                );
            }
        }
    }

    #[cfg(feature = "svg")]
    fn draw_svg(&self, scene: &mut impl PaintScene) {
        use style::properties::generated::longhands::object_fit::computed_value::T as ObjectFit;

        let Some(svg) = self.svg else {
            return;
        };

        let width = self.frame.content_box.width() as u32;
        let height = self.frame.content_box.height() as u32;
        let svg_size = svg.size();

        let x = self.frame.content_box.origin().x;
        let y = self.frame.content_box.origin().y;

        let object_fit = if self.node.local_name() == "img" || self.element.content_image.is_some() {
            self.style.clone_object_fit()
        } else {
            ObjectFit::Contain
        };
        let object_position = self.style.clone_object_position();

        // Apply object-fit algorithm
        let container_size = taffy::Size {
            width: width as f32,
            height: height as f32,
        };
        let object_size = taffy::Size {
            width: svg_size.width(),
            height: svg_size.height(),
        };
        let paint_size = compute_object_fit(container_size, Some(object_size), object_fit);

        // Compute object-position
        let x_offset = object_position.horizontal.resolve(
            CSSPixelLength::new(container_size.width - paint_size.width) / self.scale as f32,
        ) * self.scale as f32;
        let y_offset = object_position.vertical.resolve(
            CSSPixelLength::new(container_size.height - paint_size.height) / self.scale as f32,
        ) * self.scale as f32;
        let x = x + x_offset.px() as f64;
        let y = y + y_offset.px() as f64;

        let x_scale = paint_size.width as f64 / object_size.width as f64;
        let y_scale = paint_size.height as f64 / object_size.height as f64;

        let transform = self
            .transform
            .pre_scale_non_uniform(x_scale, y_scale)
            .then_translate(Vec2 { x, y });

        anyrender_svg::render_svg_tree(scene, svg, transform);
    }

    fn draw_image(&self, scene: &mut impl PaintScene) {
        if self.element.content_image.is_none()
            && let Some(canvas) = self.element.canvas_data()
            && let Some([width, height]) = canvas.texture_size
        {
            let rect = self.frame.content_box;
            let transform = self.transform
                .pre_translate(rect.origin().to_vec2())
                .pre_scale_non_uniform(rect.width() / f64::from(width), rect.height() / f64::from(height));
            let image: anyrender::Paint = anyrender::Paint::Custom(Arc::new(crate::CanvasTexture {
                id: canvas.custom_paint_source_id,
                width,
                height,
            }));
            scene.fill(Fill::NonZero, transform, &image, None,
                &Rect::new(0.0, 0.0, f64::from(width), f64::from(height)));
            return;
        }
        if let Some(image) = self.element.effective_raster_image_data() {
            let x = self.frame.content_box.origin().x;
            let y = self.frame.content_box.origin().y;

            let object_fit = self.style.clone_object_fit();
            let object_position = self.style.clone_object_position();
            let image_rendering = self.style.clone_image_rendering();
            let quality = to_image_quality(image_rendering);

            // Fit intrinsic image dimensions in CSS pixels. Only the final
            // paint transform converts to device pixels, including none and
            // scale-down, whose result can retain the intrinsic dimensions.
            let container_size = taffy::Size {
                width: (self.frame.content_box.width() / self.scale) as f32,
                height: (self.frame.content_box.height() / self.scale) as f32,
            };
            let object_size = taffy::Size {
                width: image.width as f32,
                height: image.height as f32,
            };
            let paint_size = compute_object_fit(container_size, Some(object_size), object_fit);

            // Compute object-position
            let x_offset = object_position.horizontal.resolve(
                CSSPixelLength::new(container_size.width - paint_size.width),
            ) * self.scale as f32;
            let y_offset = object_position.vertical.resolve(
                CSSPixelLength::new(container_size.height - paint_size.height),
            ) * self.scale as f32;
            let x = x + x_offset.px() as f64;
            let y = y + y_offset.px() as f64;

            let x_scale = paint_size.width as f64 * self.scale / object_size.width as f64;
            let y_scale = paint_size.height as f64 * self.scale / object_size.height as f64;
            let transform = self
                .transform
                .pre_translate(Vec2 { x, y })
                .pre_scale_non_uniform(x_scale, y_scale);

            scene.draw_image(to_peniko_image(image, quality).as_ref(), transform);
        }
    }

    #[cfg(feature = "custom-widget")]
    fn draw_custom_widget(&self, scene: &mut impl PaintScene) {
        if let Some(widget_scene) = self.custom_widget_scene {
            let x = self.frame.content_box.origin().x;
            let y = self.frame.content_box.origin().y;
            let transform = self.transform.then_translate(Vec2 { x, y });

            // TODO: eliminate clone
            scene.append_scene(widget_scene.clone(), transform);
        }
    }

    fn draw_sub_document(&self, scene: &mut (impl PaintScene + crate::SubtreeCacheHook)) {
        if let Some(sub_doc) = self.element.sub_doc_data().map(|doc| doc.inner()) {
            let scale = self.scale;
            let width = self.frame.content_box.width() as u32;
            let height = self.frame.content_box.height() as u32;

            // TODO: Support arbitrary transforms of subdocuments
            let translation = self.transform.translation();
            let initial_x = translation.x + self.frame.content_box.origin().x;
            let initial_y = translation.y + self.frame.content_box.origin().y;
            // let transform = self.transform.then_translate(Vec2 { x, y });

            let painter = BlitzDomPainter::new(
                &sub_doc,
                scale,
                width,
                height,
                initial_x,
                initial_y,
                self.custom_widget_scenes,
            );
            scene.enter_sub_document();
            painter.paint_scene(scene);
            scene.exit_sub_document();
        }
    }

    fn stroke_devtools(&self, scene: &mut impl PaintScene) {
        if self.devtools.show_layout {
            let shape = &self.frame.border_box;
            let stroke = Stroke::new(self.scale);

            let stroke_color = match self.node.taffy_display() {
                taffy::Display::Block | taffy::Display::FlowRoot => {
                    Color::new([1.0, 0.0, 0.0, 1.0])
                }
                taffy::Display::Flex => Color::new([0.0, 1.0, 0.0, 1.0]),
                taffy::Display::Grid => Color::new([0.0, 0.0, 1.0, 1.0]),
                taffy::Display::None => Color::new([0.0, 0.0, 1.0, 1.0]),
            };

            scene.stroke(&stroke, self.transform, stroke_color, None, &shape);
        }
    }
}
impl<'dom, 'a> std::ops::Deref for ElementCx<'dom, 'a> {
    type Target = BlitzDomPainter<'dom, 'a>;
    fn deref(&self) -> &Self::Target {
        self.context
    }
}

fn insets_from_taffy_rect(input: taffy::Rect<f64>) -> Insets {
    Insets {
        x0: input.left,
        y0: input.top,
        x1: input.right,
        y1: input.bottom,
    }
}

/// Convert Stylo and Taffy types into Kurbo types
fn create_css_rect(style: &ComputedValues, layout: &Layout, scale: f64) -> CssBox {
    // Resolve and rescale
    // We have to scale since document pixels are not same same as rendered pixels
    let width: f64 = layout.size.width as f64;
    let height: f64 = layout.size.height as f64;
    let border_box = Rect::new(0.0, 0.0, width * scale, height * scale);
    let border = insets_from_taffy_rect(layout.border.map(|p| p as f64 * scale));
    let padding = insets_from_taffy_rect(layout.padding.map(|p| p as f64 * scale));
    let outline_width = style.get_outline().outline_width.0.to_f64_px() * scale;

    // Resolve the radii to a length. need to downscale since the radii are in document pixels
    let resolve_w = CSSPixelLength::new(width as _);
    let resolve_h = CSSPixelLength::new(height as _);
    let resolve_radii = |radius: &BorderCornerRadius| -> Vec2 {
        Vec2 {
            x: scale * radius.0.width.0.resolve(resolve_w).px() as f64,
            y: scale * radius.0.height.0.resolve(resolve_h).px() as f64,
        }
    };
    let s_border = style.get_border();
    let border_radii = NonUniformRoundedRectRadii {
        top_left: resolve_radii(&s_border.border_top_left_radius),
        top_right: resolve_radii(&s_border.border_top_right_radius),
        bottom_right: resolve_radii(&s_border.border_bottom_right_radius),
        bottom_left: resolve_radii(&s_border.border_bottom_left_radius),
    };

    CssBox::new(border_box, border, padding, outline_width, border_radii)
}

#[cfg(test)]
mod backdrop_clip_tests {
    use super::*;
    use anyrender::{Glyph, NormalizedCoord, PaintRef};
    use blitz_dom::{Attribute, BaseDocument, DocumentConfig, qual_name};
    use blitz_traits::shell::{ColorScheme, Viewport};
    use kurbo::{BezPath, PathEl, Rect, Stroke, Vec2};
    use peniko::{BlendMode, Fill, FontData, StyleRef};

    #[derive(Debug)]
    enum RecordedOp {
        PushLayer {
            alpha: f32,
            clip: BezPath,
            has_filter: bool,
            has_backdrop: bool,
        },
        PushClip {
            _clip: BezPath,
        },
        PopLayer,
        Fill {
            bounds: Rect,
        },
        DrawBoxShadow {
            translation: Vec2,
            std_dev: f64,
        },
    }

    #[derive(Default)]
    struct RecordingScene {
        ops: Vec<RecordedOp>,
    }

    impl anyrender::RenderContext for RecordingScene {}

    impl PaintScene for RecordingScene {
        fn reset(&mut self) {
            self.ops.clear();
        }
        fn push_layer(
            &mut self,
            _fill: Fill,
            _blend: impl Into<BlendMode>,
            alpha: f32,
            _transform: Affine,
            clip: &impl Shape,
            filter: Option<Arc<anyrender::Filter>>,
            backdrop_filter: Option<Arc<anyrender::Filter>>,
        ) {
            self.ops.push(RecordedOp::PushLayer {
                alpha,
                clip: clip.into_path(0.1),
                has_filter: filter.is_some(),
                has_backdrop: backdrop_filter.is_some(),
            });
        }
        fn push_clip_layer(&mut self, _fill: Fill, _transform: Affine, clip: &impl Shape) {
            self.ops.push(RecordedOp::PushClip {
                _clip: clip.into_path(0.1),
            });
        }
        fn pop_layer(&mut self) {
            self.ops.push(RecordedOp::PopLayer);
        }
        fn stroke<'a>(
            &mut self,
            _style: &Stroke,
            _transform: Affine,
            _paint: impl Into<PaintRef<'a>>,
            _brush_transform: Option<Affine>,
            _shape: &impl Shape,
        ) {
        }
        fn fill<'a>(
            &mut self,
            _fill: Fill,
            transform: Affine,
            _paint: impl Into<PaintRef<'a>>,
            _brush_transform: Option<Affine>,
            shape: &impl Shape,
        ) {
            let bounds = (transform * shape.into_path(0.1)).bounding_box();
            self.ops.push(RecordedOp::Fill { bounds });
        }
        fn draw_glyphs<'a, 's: 'a>(
            &'a mut self,
            _font: &'a FontData,
            _font_size: f32,
            _hint: bool,
            _normalized_coords: &'a [NormalizedCoord],
            _embolden: Vec2,
            _style: impl Into<StyleRef<'a>>,
            _paint: impl Into<PaintRef<'a>>,
            _brush_alpha: f32,
            _transform: Affine,
            _glyph_transform: Option<Affine>,
            _glyphs: impl Iterator<Item = Glyph> + Clone,
        ) {
        }
        fn draw_box_shadow(
            &mut self,
            transform: Affine,
            _rect: Rect,
            _brush: peniko::Color,
            _radius: f64,
            std_dev: f64,
        ) {
            self.ops.push(RecordedOp::DrawBoxShadow {
                translation: transform.translation(),
                std_dev,
            });
        }
    }

    fn paint_styled_box(box_style: &str, child_style: Option<&str>) -> RecordingScene {
        paint_styled_box_at_scale(box_style, child_style, 1.0)
    }

    fn paint_styled_box_at_scale(
        box_style: &str,
        child_style: Option<&str>,
        scale: f64,
    ) -> RecordingScene {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, scale as f32, ColorScheme::Dark)),
            ..Default::default()
        });
        doc.add_user_agent_stylesheet("html, body, div { display: block; }");
        let root_id = doc.root_node().id;
        let style_attr = |v: &str| Attribute {
            name: qual_name!("style"),
            value: v.to_string(),
        };
        let mut m = doc.mutate();
        let html = m.create_element(qual_name!("html"), vec![]);
        let body = m.create_element(qual_name!("body"), vec![style_attr("margin:0")]);
        let el = m.create_element(qual_name!("div"), vec![style_attr(box_style)]);
        if let Some(cs) = child_style {
            let child = m.create_element(qual_name!("div"), vec![style_attr(cs)]);
            m.append_children(el, &[child]);
        }
        m.append_children(body, &[el]);
        m.append_children(html, &[body]);
        m.append_children(root_id, &[html]);
        drop(m);
        doc.resolve(0.0);

        let mut scene = RecordingScene::default();
        crate::paint_scene(&mut scene, &mut doc, scale, 400, 300, 0, 0);
        scene
    }

    fn path_has_curves(path: &BezPath) -> bool {
        path.elements()
            .iter()
            .any(|el| matches!(el, PathEl::CurveTo(..) | PathEl::QuadTo(..)))
    }

    #[test]
    fn circular_backdrop_filter_preserves_rounded_border_box_path() {
        let scene = paint_styled_box(
            "width:80px;height:80px;border-radius:50%;background:rgba(40,40,40,0.5);backdrop-filter:blur(8px);",
            None,
        );
        let backdrop_clips: Vec<&BezPath> = scene
            .ops
            .iter()
            .filter_map(|op| match op {
                RecordedOp::PushLayer {
                    has_backdrop: true,
                    clip,
                    ..
                } => Some(clip),
                _ => None,
            })
            .collect();
        assert_eq!(backdrop_clips.len(), 1, "expected exactly 1 backdrop layer");
        assert!(
            path_has_curves(backdrop_clips[0]),
            "backdrop-filter clip must preserve rounded border-radius curves, got {:?}",
            backdrop_clips[0]
        );
    }

    #[test]
    fn circular_backdrop_filter_with_opacity_preserves_rounded_border_box_path() {
        let scene = paint_styled_box(
            "width:80px;height:80px;border-radius:50%;opacity:0.85;background:rgba(40,40,40,0.5);backdrop-filter:blur(6px);",
            None,
        );
        let backdrop_layer = scene.ops.iter().find_map(|op| match op {
            RecordedOp::PushLayer {
                has_backdrop: true,
                alpha,
                clip,
                ..
            } => Some((*alpha, clip)),
            _ => None,
        });
        let (alpha, clip) = backdrop_layer.expect("expected combined opacity+backdrop layer");
        assert!((alpha - 0.85).abs() < 1e-3);
        assert!(
            path_has_curves(clip),
            "opacity + backdrop-filter clip must preserve border-radius curves"
        );
    }

    #[test]
    fn backdrop_filter_only_layer_pops_before_overflowing_children() {
        let scene = paint_styled_box(
            "width:200px;height:36px;background:rgba(0,0,0,0.8);backdrop-filter:blur(10px);",
            Some("width:44px;height:44px;background:#ffffff;"),
        );
        let push_idx = scene
            .ops
            .iter()
            .position(|op| matches!(op, RecordedOp::PushLayer { has_backdrop: true, .. }))
            .expect("expected backdrop PushLayer");
        let pop_idx = scene
            .ops
            .iter()
            .enumerate()
            .skip(push_idx + 1)
            .find_map(|(i, op)| matches!(op, RecordedOp::PopLayer).then_some(i))
            .expect("expected PopLayer for backdrop layer");
        let child_fill_after_pop = scene.ops[pop_idx + 1..].iter().any(|op| {
            matches!(op, RecordedOp::Fill { bounds } if (bounds.height() - 44.0).abs() < 1.0)
        });
        assert!(
            child_fill_after_pop,
            "overflowing child (44px) must be painted after parent backdrop-filter layer pops; ops={:?}",
            scene.ops
        );
    }

    #[test]
    fn foreground_blur_filter_still_expands_clip_bounds() {
        let scene = paint_styled_box(
            "width:80px;height:80px;border-radius:50%;background:#ff0000;filter:blur(10px);",
            None,
        );
        let filter_clip = scene
            .ops
            .iter()
            .find_map(|op| match op {
                RecordedOp::PushLayer {
                    has_filter: true,
                    clip,
                    ..
                } => Some(clip.bounding_box()),
                _ => None,
            })
            .expect("expected foreground filter PushLayer");
        assert!(
            filter_clip.x0 < 0.0 && filter_clip.y0 < 0.0 && filter_clip.x1 > 80.0 && filter_clip.y1 > 80.0,
            "foreground blur clip must expand beyond border-box, got {:?}",
            filter_clip
        );
    }

    #[test]
    fn outset_box_shadow_scales_blur_and_converts_to_std_dev_at_hidpi() {
        let scene = paint_styled_box_at_scale(
            "width:80px;height:80px;background:#fff;box-shadow:4px 6px 10px 2px rgba(0,0,0,0.5);",
            None,
            2.0,
        );
        let (translation, std_dev) = scene
            .ops
            .iter()
            .find_map(|op| match op {
                RecordedOp::DrawBoxShadow {
                    translation,
                    std_dev,
                } => Some((*translation, *std_dev)),
                _ => None,
            })
            .expect("expected outset DrawBoxShadow");
        assert!((translation.x - 8.0).abs() < 1e-3);
        assert!((translation.y - 12.0).abs() < 1e-3);
        assert!((std_dev - 10.0).abs() < 1e-3, "expected blur(10) * scale(2) * 0.5 = 10.0, got {std_dev}");
    }

    #[test]
    fn inset_box_shadow_scales_offsets_and_converts_blur_to_std_dev_at_hidpi() {
        let scene = paint_styled_box_at_scale(
            "width:80px;height:80px;background:#fff;box-shadow:inset 3px 5px 10px 0px rgba(0,0,0,0.5);",
            None,
            2.0,
        );
        let (translation, std_dev) = scene
            .ops
            .iter()
            .find_map(|op| match op {
                RecordedOp::DrawBoxShadow {
                    translation,
                    std_dev,
                } => Some((*translation, *std_dev)),
                _ => None,
            })
            .expect("expected inset DrawBoxShadow");
        assert!((translation.x - 6.0).abs() < 1e-3);
        assert!((translation.y - 10.0).abs() < 1e-3);
        assert!((std_dev - 10.0).abs() < 1e-3, "expected blur(10) * scale(2) * 0.5 = 10.0, got {std_dev}");
    }

    #[test]
    fn inline_fragment_paints_ancestor_background_padding_border_and_radius() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        doc.add_user_agent_stylesheet("html, body, p { display: block; } mark, span { display: inline; }");
        let root_id = doc.root_node().id;
        let style_attr = |v: &str| Attribute {
            name: qual_name!("style"),
            value: v.to_string(),
        };
        let mut m = doc.mutate();
        let html = m.create_element(qual_name!("html", html), vec![]);
        let body = m.create_element(qual_name!("body", html), vec![style_attr("margin:0")]);
        let p = m.create_element(
            qual_name!("p", html),
            vec![style_attr("margin:0;padding:20px;font-size:16px;line-height:24px;")],
        );
        let mark = m.create_element(
            qual_name!("mark", html),
            vec![style_attr(
                "background:#ffff00;padding:2px 6px;border:2px solid #cc0000;border-radius:6px;",
            )],
        );
        let span = m.create_element(
            qual_name!("span", html),
            vec![style_attr("background:#00ff00;")],
        );
        let txt = m.create_text_node("hello");
        m.append_children(span, &[txt]);
        m.append_children(mark, &[span]);
        m.append_children(p, &[mark]);
        m.append_children(body, &[p]);
        m.append_children(html, &[body]);
        m.append_children(root_id, &[html]);
        drop(m);
        doc.resolve(0.0);

        let mut scene = RecordingScene::default();
        crate::paint_scene(&mut scene, &mut doc, 1.0, 400, 300, 0, 0);

        // We should record at least the outer `<mark>` background + border fills and the inner `<span>` background fill.
        let fills: Vec<Rect> = scene
            .ops
            .iter()
            .filter_map(|op| match op {
                RecordedOp::Fill { bounds } if bounds.width() > 10.0 && bounds.height() > 10.0 => {
                    Some(*bounds)
                }
                _ => None,
            })
            .collect();
        assert!(
            fills.len() >= 3,
            "expected outer mark background, border, and inner span background fills, got {:?}",
            fills
        );
        // Outer mark background includes 6px horizontal padding + 2px border on each side, so it must be wider than inner span.
        let outer_w = fills[0].width();
        let inner_w = fills.last().unwrap().width();
        assert!(
            outer_w > inner_w + 10.0,
            "expected outer mark box ({outer_w}) to expand for padding+border beyond inner span ({inner_w})"
        );
    }

    #[test]
    fn progress_and_meter_paint_centered_half_height_tracks_and_fills() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            ..Default::default()
        });
        doc.add_user_agent_stylesheet("html, body, progress, meter { display: block; }");
        let root_id = doc.root_node().id;
        let attr = |name: &str, v: &str| Attribute {
            name: blitz_dom::QualName::new(
                None,
                blitz_dom::ns!(),
                blitz_dom::LocalName::from(name),
            ),
            value: v.to_string(),
        };
        let mut m = doc.mutate();
        let html = m.create_element(qual_name!("html", html), vec![]);
        let body = m.create_element(qual_name!("body", html), vec![attr("style", "margin:0")]);
        let prog = m.create_element(
            qual_name!("progress", html),
            vec![
                attr("value", "50"),
                attr("max", "100"),
                attr("style", "width:200px;height:16px;"),
            ],
        );
        let meter = m.create_element(
            qual_name!("meter", html),
            vec![
                attr("min", "0"),
                attr("max", "100"),
                attr("low", "30"),
                attr("high", "75"),
                attr("optimum", "90"),
                attr("value", "75"),
                attr("style", "width:200px;height:20px;"),
            ],
        );
        m.append_children(body, &[prog, meter]);
        m.append_children(html, &[body]);
        m.append_children(root_id, &[html]);
        drop(m);
        doc.resolve(0.0);

        let mut scene = RecordingScene::default();
        crate::paint_scene(&mut scene, &mut doc, 1.0, 400, 300, 0, 0);

        let fills: Vec<Rect> = scene
            .ops
            .iter()
            .filter_map(|op| match op {
                RecordedOp::Fill { bounds } => Some(*bounds),
                _ => None,
            })
            .collect();
        // Progress (200x16 -> track 200x8 centered at y=4..12, 50% fill 100x8)
        assert!(
            fills.iter().any(|r| (r.width() - 200.0).abs() < 0.5
                && (r.height() - 8.0).abs() < 0.5
                && (r.y0 - 4.0).abs() < 0.5),
            "expected centered half-height progress track, got {:?}",
            fills
        );
        assert!(
            fills
                .iter()
                .any(|r| (r.width() - 100.0).abs() < 0.5 && (r.height() - 8.0).abs() < 0.5),
            "expected 50% progress fill bar, got {:?}",
            fills
        );
        // Meter (200x20 at y=16..36 -> track 200x10 centered at y=21..31, 75% fill 150x10)
        assert!(
            fills.iter().any(|r| (r.width() - 200.0).abs() < 0.5
                && (r.height() - 10.0).abs() < 0.5
                && (r.y0 - 21.0).abs() < 0.5),
            "expected centered half-height meter track, got {:?}",
            fills
        );
        assert!(
            fills
                .iter()
                .any(|r| (r.width() - 150.0).abs() < 0.5 && (r.height() - 10.0).abs() < 0.5),
            "expected 75% meter fill bar, got {:?}",
            fills
        );
    }
}
