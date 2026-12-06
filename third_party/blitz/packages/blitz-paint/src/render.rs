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
    ListItemLayout, ListItemLayoutPosition, Marker, NodeData, RasterImageData, TextInputData,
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
    pub fn paint_scene(&self, scene: &mut impl PaintScene) {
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
        scene: &mut impl PaintScene,
        node_id: NodeId,
        parent_style_transform: Affine,
        clip_rect: Rect,
    ) {
        let node = &self.dom.as_ref().tree()[node_id];

        // Early return if the element is hidden
        if matches!(node.taffy_display(), taffy::Display::None) {
            return;
        }

        // Only draw elements with a style
        let Some(styles) = node.primary_styles() else {
            return;
        };

        // Hide inputs with type=hidden
        // Implemented here rather than using the style engine for performance reasons
        if node.local_name() == "input" && node.attr(local_name!("type")) == Some("hidden") {
            return;
        }

        // Hide elements with a visibility style other than visible
        if styles.get_inherited_box().visibility != StyloVisibility::Visible {
            return;
        }

        let effects = styles.get_effects();
        let opacity = effects.opacity;
        if opacity == 0.0 {
            return;
        }
        let has_opacity = opacity < 1.0;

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
            .is_some_and(|e| e.raster_image_data().is_some() || e.canvas_data().is_some_and(|c| c.texture_size.is_some()));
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

        // Don't render things that are out of view
        let overflow = node.paint_bounds(self.scale);
        let transform = parent_style_transform
            * Affine::translate(box_position)
            * node.transform().as_deref().copied().unwrap_or_default();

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

                let paint_box_contents = |cx: &mut ElementCx<'_, '_>, scene: &mut _| {
                    // TODO: allow layers with opacity to be unclipped (overflow: visible)
                    let clip = if is_text_input || is_image {
                        &cx.frame.content_box_path()
                    } else {
                        &cx.frame.padding_box_path()
                    };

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
                                x: -node.scroll_offset().x * self.scale,
                                y: -node.scroll_offset().y * self.scale,
                            });
                            cx.draw_image(scene);
                            #[cfg(feature = "svg")]
                            cx.draw_svg(scene);
                            #[cfg(feature = "custom-widget")]
                            cx.draw_custom_widget(scene);
                            cx.draw_sub_document(scene);
                            cx.draw_input(scene);
                            cx.draw_text_input_text(scene, content_position);
                            cx.draw_inline_layout(scene, content_position);
                            cx.draw_marker(scene, content_position);
                            cx.draw_children(scene, cx.transform, child_clip_rect);
                        },
                    );

                    // Overlay scrollbars, drawn unscrolled above the
                    // clipped content.
                    #[cfg(feature = "scrollbars")]
                    {
                        cx.transform = unscrolled_transform;
                        cx.draw_scrollbars(scene);
                    }
                };

                if backdrop_filter.is_some() && !has_opacity && filter.is_none() {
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
                    // Combined `backdrop-filter` with `opacity` or non-expanding `filter`: keep
                    // the rounded `border_box_path` clip so circular/pill elements never bleed a
                    // rectangular backdrop halo.
                    self.layer_manager.maybe_with_layer(
                        scene,
                        true,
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
                    // Opacity/Filter layer if box has opacity or a filter.
                    // Clipped to border-box (expanded by foreground filter bounds).
                    self.layer_manager.maybe_with_layer(
                        scene,
                        has_opacity || filter.is_some() || backdrop_filter.is_some(),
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
        scene: &mut impl PaintScene,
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
            svg: element.svg_data(),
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
    fn draw_scrollbars(&self, scene: &mut impl PaintScene) {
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

            // Render inline element backgrounds (e.g. `<span style="background: ...">`)
            // behind the text and selection highlight.
            crate::text::draw_inline_backgrounds(
                scene,
                text_layout.layout.lines(),
                self.context.dom,
                transform,
                self.node.id,
            );

            // Render text selection highlight (if any) using cached selection ranges
            if let Some(&(sel_start, sel_end)) = self.context.selection_ranges.get(&self.node.id) {
                crate::text::draw_text_selection(
                    scene,
                    &text_layout.layout,
                    transform,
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
                self.node.id,
                &mut draw_text_context,
            );
        }
    }

    fn draw_text_input_text(&self, scene: &mut impl PaintScene, pos: Point) {
        // Render the text in text inputs
        if let Some(input_data) = self.text_input {
            // For single-line inputs, add an offset to vertically center the text input layout
            // within the content box of it's node.
            let y_offset = self.node.text_input_v_centering_offset(self.scale);
            let pos = Point {
                x: pos.x,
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
            let mut draw_text_context = self.context.draw_text_context.borrow_mut();
            crate::text::stroke_text(
                scene,
                input_data.editor.try_layout().unwrap().lines(),
                self.context.dom,
                transform,
                self.scale,
                self.node.id,
                &mut draw_text_context,
            );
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
                                run.font(), run.font_size(), true,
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

    fn draw_marker(&self, scene: &mut impl PaintScene, pos: Point) {
        if let Some(ListItemLayout {
            marker,
            position: ListItemLayoutPosition::Outside(layout),
        }) = self.list_item
        {
            // Right align and pad the bullet when rendering outside
            let x_padding = match marker {
                Marker::Char(_) => 8.0,
                Marker::String(_) => 0.0,
            };
            // Outside markers are placed outside the list item's border box
            // (`pos` is the origin of its content box)
            let item_layout = self.node.final_layout();
            let x_offset = -(layout.full_width() / layout.scale()
                + x_padding
                + item_layout.padding.left
                + item_layout.border.left);

            // Align the marker with the baseline of the first line of text in the list item
            let y_offset = if let Some((text_layout, first_text_line)) = &self
                .element
                .inline_layout_data
                .as_ref()
                .and_then(|text_layout| Some((text_layout, text_layout.layout.lines().next()?)))
            {
                (first_text_line.metrics().baseline
                    - layout.lines().next().unwrap().metrics().baseline)
                    / layout.scale()
                    + text_layout.block_offset
            } else {
                0.0
            };

            let pos = Point {
                x: pos.x + x_offset as f64,
                y: pos.y + y_offset as f64,
            };

            let transform =
                self.transform * Affine::translate((pos.x * self.scale, pos.y * self.scale));

            let mut draw_text_context = self.context.draw_text_context.borrow_mut();
            crate::text::stroke_text(
                scene,
                layout.lines(),
                self.context.dom,
                transform,
                self.scale,
                self.node.id,
                &mut draw_text_context,
            );
        }
    }

    fn draw_reparented_child(
        &self,
        scene: &mut impl PaintScene,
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
        scene: &mut impl PaintScene,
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

        // let object_fit = self.style.clone_object_fit();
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
        let paint_size = compute_object_fit(container_size, Some(object_size), ObjectFit::Contain);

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
        if let Some(canvas) = self.element.canvas_data()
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
        if let Some(image) = self.element.raster_image_data() {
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

    fn draw_sub_document(&self, scene: &mut impl PaintScene) {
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
            painter.paint_scene(scene);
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
            _transform: Affine,
            _rect: Rect,
            _brush: peniko::Color,
            _radius: f64,
            _std_dev: f64,
        ) {
        }
    }

    fn paint_styled_box(box_style: &str, child_style: Option<&str>) -> RecordingScene {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Dark)),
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
        crate::paint_scene(&mut scene, &mut doc, 1.0, 400, 300, 0, 0);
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
}
