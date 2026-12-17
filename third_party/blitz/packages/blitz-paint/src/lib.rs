//! Paint a [`blitz_dom::BaseDocument`] by pushing [`anyrender`] drawing commands into
//! an impl [`anyrender::PaintScene`].

#![allow(clippy::collapsible_if)]

mod color;
mod debug_overlay;
mod filters;
mod gradient;
mod kurbo_css;
mod layers;
mod render;
mod sizing;
mod text;

use std::collections::HashMap;

use anyrender::{PaintScene, Scene};
use blitz_dom::{BaseDocument, NodeId, util::Color};
use render::BlitzDomPainter;

/// Cache key identifying a single element subtree's paint inputs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SubtreeCacheKey {
    pub node_id: u64,
    pub paint_version: u64,
    pub layout_bits: [u32; 4],
    pub scroll_bits: [u64; 2],
    pub transform_bits: [u64; 6],
    pub clip_bits: [u64; 4],
    /// Screen-space bounding box of this subtree (`[x0, y0, x1, y1]` bits), enabling
    /// translation-shifted replay when strictly inside both recorded and current clip rects.
    pub bounds_bits: [u64; 4],
}

/// Metadata describing an element candidate for L2-B DamageRect tracking and L3 GPU Layerization.
#[derive(Debug, Clone, Copy)]
pub struct ElementCompositorInfo {
    pub node_id: u64,
    pub paint_version: u64,
    /// Self-only painted visual fingerprint (excludes child elements, own transform, and own opacity).
    pub self_visual_key: u64,
    /// Content hash excluding this element's own CSS `transform` and `opacity`.
    pub local_content_key: u64,
    pub parent_transform: kurbo::Affine,
    pub box_position: kurbo::Vec2,
    pub local_css_transform: kurbo::Affine,
    pub border_box_size: (f64, f64),
    pub local_ink_bounds: kurbo::Rect,
    pub screen_ink_bbox: kurbo::Rect,
    pub clip_rect: kurbo::Rect,
    pub border_radii: [f32; 4],
    pub opacity: f32,
    pub will_change_transform_or_opacity: bool,
    pub has_active_css_animation: bool,
    pub has_foreground_filter: bool,
    pub has_backdrop_filter: bool,
    pub has_complex_isolation: bool,
    pub subtree_blocks_layer_promotion: bool,
}

/// Metadata describing a scroll container's scrollable content box for L3 `ScrollTree` layerization.
#[derive(Debug, Clone, Copy)]
pub struct ScrollContentCompositorInfo {
    pub node_id: u64,
    /// Content hash of scrolled children excluding `scroll_offset`.
    pub content_key: u64,
    pub unscrolled_transform: kurbo::Affine,
    pub padding_clip_box: kurbo::Rect,
    pub padding_radii: [f32; 4],
    pub ancestor_clip_rect: kurbo::Rect,
    pub scroll_offset: (f64, f64),
    pub scroll_extent: (f64, f64),
    pub active_scroll: bool,
    pub subtree_blocks_layer_promotion: bool,
}

/// Action returned by [`SubtreeCacheHook::begin_element_compositor`].
#[derive(Debug, Clone, Copy)]
pub enum ElementPaintAction {
    Inline,
    SkipPromotedLayer,
    RecordPromotedLayer {
        layer_origin: kurbo::Vec2,
        layer_size: (u32, u32),
    },
}

/// Optional retained-subtree hook implemented by display-list recorders to skip
/// re-walking unchanged DOM subtrees during `paint_scene_with_cache`.
pub trait SubtreeCacheHook {
    fn compositor_hooks_enabled(&self) -> bool {
        false
    }
    fn is_resident_promoted_element(&self, _node_id: u64) -> bool {
        false
    }
    fn is_resident_scroll_layer(&self, _node_id: u64) -> bool {
        false
    }
    fn begin_element_compositor(&mut self, _info: &ElementCompositorInfo) -> ElementPaintAction {
        ElementPaintAction::Inline
    }
    fn end_element_compositor(&mut self, _node_id: u64, _was_promoted: bool) {}
    fn begin_scroll_content_compositor(
        &mut self,
        _info: &ScrollContentCompositorInfo,
    ) -> ElementPaintAction {
        ElementPaintAction::Inline
    }
    fn end_scroll_content_compositor(&mut self, _node_id: u64, _was_promoted: bool) {}
    fn subtree_cache_enabled(&self) -> bool {
        false
    }
    fn try_replay_subtree(&mut self, _key: &SubtreeCacheKey) -> bool {
        false
    }
    fn try_replay_subtree_exact(&mut self, _probe_key: &SubtreeCacheKey) -> bool {
        false
    }
    fn try_replay_subtree_translated(
        &mut self,
        _full_key: &SubtreeCacheKey,
        _checkpoint: usize,
    ) -> bool {
        false
    }
    fn begin_subtree(&mut self) -> usize {
        0
    }
    fn cancel_subtree(&mut self, _checkpoint: usize) {}
    fn end_subtree(&mut self, _checkpoint: usize, _key: SubtreeCacheKey) {}
    fn record_inline_damage_node_compositor(
        &mut self,
        _node_id: u64,
        _self_visual_key: u64,
        _screen_ink_bbox: kurbo::Rect,
        _transform_bits: [u64; 6],
        _opacity_bits: u32,
    ) {
    }
    fn enter_sub_document(&mut self) {}
    fn exit_sub_document(&mut self) {}
    fn get_cached_base_visual_key(
        &self,
        _node_id: u64,
        _paint_version: u64,
        _layout_sig: u64,
    ) -> Option<u64> {
        None
    }
    fn put_cached_base_visual_key(
        &mut self,
        _node_id: u64,
        _paint_version: u64,
        _layout_sig: u64,
        _key: u64,
    ) {
    }
    fn get_cached_style_visual_hash(
        &self,
        _node_id: u64,
        _style_ptrs: [usize; 7],
    ) -> Option<u64> {
        None
    }
    fn put_cached_style_visual_hash(
        &mut self,
        _node_id: u64,
        _style_ptrs: [usize; 7],
        _hash: u64,
    ) {
    }
    fn get_cached_subtree_content_meta(
        &self,
        _node_id: u64,
        _children_sig: u64,
    ) -> Option<(u64, bool)> {
        None
    }
    fn put_cached_subtree_content_meta(
        &mut self,
        _node_id: u64,
        _children_sig: u64,
        _content_key: u64,
        _blocks_promotion: bool,
    ) {
    }
    fn record_overlay_scrollbar_compositor(
        &mut self,
        _node_id: u64,
        _sb_visual_key: u64,
        _sb_screen_bbox: kurbo::Rect,
    ) {
    }
    fn notify_inline_scroll_fallback(&mut self, _node_id: u64, _scroll_bits: [u64; 2]) {}
}

struct NoopCacheScene<'a, S: PaintScene>(&'a mut S);

impl<S: PaintScene> SubtreeCacheHook for NoopCacheScene<'_, S> {}

impl<S: PaintScene> anyrender::RenderContext for NoopCacheScene<'_, S> {}

impl<S: PaintScene> PaintScene for NoopCacheScene<'_, S> {
    fn reset(&mut self) {
        self.0.reset();
    }
    fn push_layer(
        &mut self,
        fill: peniko::Fill,
        blend: impl Into<peniko::BlendMode>,
        alpha: f32,
        transform: kurbo::Affine,
        clip: &impl kurbo::Shape,
        filter: Option<std::sync::Arc<anyrender::Filter>>,
        backdrop_filter: Option<std::sync::Arc<anyrender::Filter>>,
    ) {
        self.0
            .push_layer(fill, blend, alpha, transform, clip, filter, backdrop_filter);
    }
    fn push_clip_layer(
        &mut self,
        fill: peniko::Fill,
        transform: kurbo::Affine,
        clip: &impl kurbo::Shape,
    ) {
        self.0.push_clip_layer(fill, transform, clip);
    }
    fn pop_layer(&mut self) {
        self.0.pop_layer();
    }
    fn stroke<'a>(
        &mut self,
        style: &kurbo::Stroke,
        transform: kurbo::Affine,
        paint: impl Into<anyrender::PaintRef<'a>>,
        brush_transform: Option<kurbo::Affine>,
        shape: &impl kurbo::Shape,
    ) {
        self.0
            .stroke(style, transform, paint, brush_transform, shape);
    }
    fn fill<'a>(
        &mut self,
        fill: peniko::Fill,
        transform: kurbo::Affine,
        paint: impl Into<anyrender::PaintRef<'a>>,
        brush_transform: Option<kurbo::Affine>,
        shape: &impl kurbo::Shape,
    ) {
        self.0
            .fill(fill, transform, paint, brush_transform, shape);
    }
    fn draw_glyphs<'a, 's: 'a>(
        &'a mut self,
        font: &'a peniko::FontData,
        font_size: f32,
        hint: bool,
        normalized_coords: &'a [anyrender::NormalizedCoord],
        embolden: kurbo::Vec2,
        style: impl Into<peniko::StyleRef<'a>>,
        paint: impl Into<anyrender::PaintRef<'a>>,
        brush_alpha: f32,
        transform: kurbo::Affine,
        glyph_transform: Option<kurbo::Affine>,
        glyphs: impl Iterator<Item = anyrender::Glyph> + Clone,
    ) {
        self.0.draw_glyphs(
            font,
            font_size,
            hint,
            normalized_coords,
            embolden,
            style,
            paint,
            brush_alpha,
            transform,
            glyph_transform,
            glyphs,
        );
    }
    fn draw_box_shadow(
        &mut self,
        transform: kurbo::Affine,
        rect: kurbo::Rect,
        color: peniko::Color,
        radius: f64,
        std_dev: f64,
    ) {
        self.0
            .draw_box_shadow(transform, rect, color, radius, std_dev);
    }
}

/// A renderer-owned texture in a canvas content box.
#[derive(Clone, Copy)]
pub struct CanvasTexture {
    pub id: u64,
    pub width: u32,
    pub height: u32,
}

const FONT_EMBOLDEN_ENABLED: bool = cfg!(any(
    feature = "font-embolden",
    all(feature = "apple-font-embolden", target_os = "macos"),
    all(feature = "apple-font-embolden", target_os = "ios"),
));

/// The default color for text selection highlights
const SELECTION_COLOR: Color = Color::from_rgb8(25, 103, 210);

/// Pre-computed `Scene`s for each CustomWidget, keyed by `(document id, node id)`
type CustomWidgetSceneMap = HashMap<(usize, NodeId), Scene>;

/// Paint a [`blitz_dom::BaseDocument`] by pushing drawing commands into
/// an impl [`anyrender::PaintScene`].
///
/// This function assumes that the styles and layout in the [`BaseDocument`] are already
/// resolved. Please ensure that this is the case before trying to paint.
///
/// The implementation of [`PaintScene`] is responsible for handling the commands that are pushed into it.
/// Generally this will involve executing them to draw a rasterized image/texture. But in some cases it may choose to
/// transform them to a vector format (e.g. SVG/PDF) or serialize them in raw form for later use.
pub fn paint_scene(
    scene: &mut impl PaintScene,
    doc: &mut BaseDocument,
    scale: f64,
    width: u32,
    height: u32,
    x_offset: u32,
    y_offset: u32,
) {
    // Run `.paint()` on every custom widget in the document (and all subdocuments) ahead of time.
    // This helps us avoid borrow-checker issues as we recurse down the tree (`.paint()` require `&mut self`).
    //
    // TODO: Take widget and sub-document visibility into account
    #[allow(unused_mut)]
    let mut custom_widget_scenes: CustomWidgetSceneMap = HashMap::new();
    #[cfg(feature = "custom-widget")]
    if doc.has_custom_widgets_or_subdocs() {
        build_custom_widget_scenes(&mut custom_widget_scenes, doc, scene, scale);
    }

    let generator = BlitzDomPainter::new(
        doc,
        scale,
        width,
        height,
        x_offset as f64,
        y_offset as f64,
        &custom_widget_scenes,
    );
    let mut wrapped = NoopCacheScene(scene);
    generator.paint_scene(&mut wrapped);
}

/// Paint a [`blitz_dom::BaseDocument`] into a `PaintScene` that implements
/// [`SubtreeCacheHook`] to skip re-walking unchanged DOM subtrees.
pub fn paint_scene_with_cache(
    scene: &mut (impl PaintScene + SubtreeCacheHook),
    doc: &mut BaseDocument,
    scale: f64,
    width: u32,
    height: u32,
    x_offset: u32,
    y_offset: u32,
) {
    #[allow(unused_mut)]
    let mut custom_widget_scenes: CustomWidgetSceneMap = HashMap::new();
    #[cfg(feature = "custom-widget")]
    if doc.has_custom_widgets_or_subdocs() {
        build_custom_widget_scenes(&mut custom_widget_scenes, doc, scene, scale);
    }

    let generator = BlitzDomPainter::new(
        doc,
        scale,
        width,
        height,
        x_offset as f64,
        y_offset as f64,
        &custom_widget_scenes,
    );
    generator.paint_scene(scene);
}

#[cfg(feature = "custom-widget")]
fn build_custom_widget_scenes(
    custom_widget_scenes: &mut CustomWidgetSceneMap,
    doc: &mut BaseDocument,
    render_ctx: &mut impl anyrender::RenderContext,
    scale: f64,
) {
    let doc_id = doc.id();

    // Process scenes for every custom widget in the document
    let custom_widget_node_ids = doc.custom_widget_node_ids();
    for node_id in custom_widget_node_ids.into_iter() {
        if let Some(scene) = process_custom_widget_node(doc, render_ctx, node_id, scale) {
            custom_widget_scenes.insert((doc_id, node_id), scene);
        }
    }

    // Recurse into sub documents
    let sub_document_node_ids = doc.sub_document_node_ids();
    for node_id in sub_document_node_ids.into_iter() {
        if let Some(sub_doc) = doc.get_node_mut(node_id).and_then(|node| node.subdoc_mut()) {
            let mut inner = sub_doc.inner_mut();
            build_custom_widget_scenes(custom_widget_scenes, &mut inner, render_ctx, scale);
        }
    }
}

#[cfg(feature = "custom-widget")]
fn process_custom_widget_node(
    doc: &mut BaseDocument,
    render_ctx: &mut impl anyrender::RenderContext,
    node_id: NodeId,
    scale: f64,
) -> Option<Scene> {
    use blitz_dom::node::{CustomWidgetStatus, ProxyRenderContext};

    let node = doc.get_node_mut(node_id)?;
    let width = (node.final_layout().size.width as f64 * scale) as u32;
    let height = (node.final_layout().size.height as f64 * scale) as u32;

    if width == 0 || height == 0 {
        return None;
    }

    let style = (*node.stylo_element_data().primary_styles()?).clone();
    let element = node.data.downcast_element_mut()?;
    let widget_data = element.custom_widget_data_mut()?;

    let mut render_ctx = ProxyRenderContext {
        inner: render_ctx,
        resource_ids: &mut widget_data.active_resource_ids,
    };

    if widget_data.status == CustomWidgetStatus::Suspended {
        widget_data.widget.can_create_surfaces(&mut render_ctx);
        widget_data.status = CustomWidgetStatus::Active;
    }

    let widget_scene = widget_data
        .widget
        .paint(&mut render_ctx, &style, width, height, scale);

    Some(widget_scene)
}
