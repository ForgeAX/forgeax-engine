//! W3C SVG 2 / CSS UI 4 vector hit-testing and bounding-box resolution for
//! inline `<svg>` subtrees backed by [`usvg::Tree`].
//!
//! Coordinates are mapped through the exact same `content_box` + `object-fit`
//! (`Contain` for inline `<svg>`) + `object-position` transform used by
//! `blitz-paint::draw_svg`, keeping visual rendering and hit-testing in
//! bit-for-bit geometric agreement.

use blitz_traits::node_id::NodeId;
use kurbo::{BezPath, Point, Rect, Shape};
use style::computed_values::pointer_events::T as PointerEvents;
use style::computed_values::visibility::T as Visibility;
use style::values::computed::CSSPixelLength;
use usvg::tiny_skia_path;

use super::{Node, SvgImageData};

/// Affine mapping from `usvg::Tree` root coordinates to the inline `<svg>`
/// element's border-box local CSS pixel space.
#[derive(Debug, Clone, Copy)]
pub(crate) struct SvgContentTransform {
    pub origin_x: f32,
    pub origin_y: f32,
    pub scale_x: f32,
    pub scale_y: f32,
}

impl SvgContentTransform {
    /// Compute the mapping for an inline `<svg>` node, matching
    /// `blitz-paint`'s `draw_svg` (`ObjectFit::Contain` + `object-position`).
    pub(crate) fn for_inline_svg(svg_node: &Node, svg_data: &SvgImageData) -> Option<Self> {
        let svg_size = svg_data.tree.size();
        let obj_w = svg_size.width();
        let obj_h = svg_size.height();
        if !obj_w.is_finite() || !obj_h.is_finite() || obj_w <= 0.0 || obj_h <= 0.0 {
            return None;
        }

        let fl = svg_node.final_layout();
        let content_x = fl.padding.left + fl.border.left;
        let content_y = fl.padding.top + fl.border.top;
        let container_w =
            (fl.size.width - fl.padding.horizontal_axis_sum() - fl.border.horizontal_axis_sum())
                .max(0.0);
        let container_h =
            (fl.size.height - fl.padding.vertical_axis_sum() - fl.border.vertical_axis_sum())
                .max(0.0);
        if container_w <= 0.0 || container_h <= 0.0 {
            return None;
        }

        // Exact `ObjectFit::Contain` math matching `blitz-paint/src/sizing.rs`.
        let x_ratio = container_w / obj_w;
        let y_ratio = container_h / obj_h;
        let ratio = x_ratio.min(y_ratio);
        let paint_w = obj_w * ratio;
        let paint_h = obj_h * ratio;

        let (x_offset, y_offset) = if let Some(style) = svg_node.primary_styles() {
            let object_position = style.clone_object_position();
            let xo = object_position
                .horizontal
                .resolve(CSSPixelLength::new(container_w - paint_w))
                .px();
            let yo = object_position
                .vertical
                .resolve(CSSPixelLength::new(container_h - paint_h))
                .px();
            (xo, yo)
        } else {
            ((container_w - paint_w) * 0.5, (container_h - paint_h) * 0.5)
        };

        let scale_x = paint_w / obj_w;
        let scale_y = paint_h / obj_h;
        if scale_x <= 0.0 || scale_y <= 0.0 {
            return None;
        }

        Some(Self {
            origin_x: content_x + x_offset,
            origin_y: content_y + y_offset,
            scale_x,
            scale_y,
        })
    }

    #[inline]
    pub(crate) fn local_to_svg(&self, local_x: f32, local_y: f32) -> (f32, f32) {
        (
            (local_x - self.origin_x) / self.scale_x,
            (local_y - self.origin_y) / self.scale_y,
        )
    }

    #[inline]
    pub(crate) fn svg_rect_to_local(&self, r: usvg::Rect) -> Rect {
        Rect::new(
            (self.origin_x + r.left() * self.scale_x) as f64,
            (self.origin_y + r.top() * self.scale_y) as f64,
            (self.origin_x + r.right() * self.scale_x) as f64,
            (self.origin_y + r.bottom() * self.scale_y) as f64,
        )
    }
}

/// Hit-test inline `<svg>` child elements in reverse paint order (topmost first)
/// according to W3C SVG 2 §15.6 `pointer-events`, `<clipPath>`, and `<use>`
/// retargeting semantics.
///
/// Returns the originating DOM [`NodeId`] of the hit SVG child element, or
/// `None` if `(local_x, local_y)` misses all interactive child shapes (in which
/// case the caller falls back to the `<svg>` container box itself).
pub(crate) fn hit_inline_svg_child(
    svg_node: &Node,
    svg_data: &SvgImageData,
    local_x: f32,
    local_y: f32,
) -> Option<NodeId> {
    let xform = SvgContentTransform::for_inline_svg(svg_node, svg_data)?;
    let (ux, uy) = xform.local_to_svg(local_x, local_y);
    if !ux.is_finite() || !uy.is_finite() {
        return None;
    }

    hit_group(
        svg_node,
        svg_data,
        svg_data.tree.root(),
        ux,
        uy,
        None,
        None,
    )
}

/// Resolve the border-box-relative CSS bounding rect of an inline `<svg>`
/// descendant node (such as `<path>`, `<circle>`, `<rect>`, `<g>`, `<use>`,
/// `<text>`, `<image>`) from its enclosing `<svg>`'s parsed [`usvg::Tree`].
pub(crate) fn inline_svg_child_local_bounds(
    svg_node: &Node,
    svg_data: &SvgImageData,
    target_id: NodeId,
) -> Option<Rect> {
    let xform = SvgContentTransform::for_inline_svg(svg_node, svg_data)?;
    let mut union: Option<usvg::Rect> = None;
    collect_node_bounds(svg_data, svg_data.tree.root(), target_id, &mut union);
    union.map(|r| xform.svg_rect_to_local(r))
}

fn collect_node_bounds(
    svg_data: &SvgImageData,
    group: &usvg::Group,
    target_id: NodeId,
    out: &mut Option<usvg::Rect>,
) {
    for child in group.children() {
        let matched = svg_data.resolve_dom_node(child.id()) == Some(target_id);
        if matched {
            let bbox = child.abs_bounding_box();
            *out = Some(match *out {
                Some(prev) => union_usvg_rect(prev, bbox),
                None => bbox,
            });
            // A matched group's `abs_bounding_box()` already encompasses its descendants.
            continue;
        }
        if let usvg::Node::Group(g) = child {
            collect_node_bounds(svg_data, g, target_id, out);
        }
    }
}

#[inline]
fn union_usvg_rect(a: usvg::Rect, b: usvg::Rect) -> usvg::Rect {
    usvg::Rect::from_ltrb(
        a.left().min(b.left()),
        a.top().min(b.top()),
        a.right().max(b.right()),
        a.bottom().max(b.bottom()),
    )
    .unwrap_or(a)
}

#[inline]
fn rect_contains_point(r: usvg::Rect, x: f32, y: f32) -> bool {
    x >= r.left() && x <= r.right() && y >= r.top() && y <= r.bottom()
}

fn hit_group(
    svg_node: &Node,
    svg_data: &SvgImageData,
    group: &usvg::Group,
    ux: f32,
    uy: f32,
    use_retarget: Option<NodeId>,
    inherited_dom_id: Option<NodeId>,
) -> Option<NodeId> {
    // Fast AABB reject: union of fill & stroke bounds.
    let bbox = union_usvg_rect(group.abs_bounding_box(), group.abs_stroke_bounding_box());
    if !rect_contains_point(bbox, ux, uy) {
        return None;
    }

    // Honor `<clipPath>` attached to this group before descending.
    if let Some(clip) = group.clip_path() {
        if !point_in_clip_path(clip, group.abs_transform(), ux, uy) {
            return None;
        }
    }

    let resolved_group_dom = svg_data.resolve_dom_node(group.id());
    let next_inherited = resolved_group_dom.or(inherited_dom_id);
    // SVG 2 §5.6: pointer events inside a `<use>` shadow instance retarget to
    // the `<use>` host element in the light DOM.
    let next_use_retarget = use_retarget.or_else(|| {
        let dom_id = resolved_group_dom?;
        let is_use = svg_node
            .tree()
            .get(dom_id)
            .is_some_and(|n| n.data.is_element_with_tag_name(&markup5ever::local_name!("use")));
        is_use.then_some(dom_id)
    });

    for child in group.children().iter().rev() {
        let hit = match child {
            usvg::Node::Group(g) => hit_group(
                svg_node,
                svg_data,
                g,
                ux,
                uy,
                next_use_retarget,
                next_inherited,
            ),
            usvg::Node::Path(p) => {
                hit_path(svg_node, svg_data, p, ux, uy, next_use_retarget, next_inherited)
            }
            usvg::Node::Image(img) => hit_image(
                svg_node,
                svg_data,
                img,
                ux,
                uy,
                next_use_retarget,
                next_inherited,
            ),
            usvg::Node::Text(text) => hit_text(
                svg_node,
                svg_data,
                text,
                ux,
                uy,
                next_use_retarget,
                next_inherited,
            ),
        };
        if hit.is_some() {
            return hit;
        }
    }

    None
}

fn resolve_hit_style(svg_node: &Node, dom_id: NodeId) -> (PointerEvents, bool) {
    let Some(node) = svg_node.tree().get(dom_id) else {
        return (PointerEvents::Auto, true);
    };
    let Some(styles) = node.primary_styles() else {
        return (PointerEvents::Auto, true);
    };
    let pe = styles.clone_pointer_events();
    let visible = styles.clone_visibility() == Visibility::Visible;
    (pe, visible)
}

fn hit_path(
    svg_node: &Node,
    svg_data: &SvgImageData,
    path: &usvg::Path,
    ux: f32,
    uy: f32,
    use_retarget: Option<NodeId>,
    inherited_dom_id: Option<NodeId>,
) -> Option<NodeId> {
    let target_dom_id = use_retarget
        .or_else(|| svg_data.resolve_dom_node(path.id()))
        .or(inherited_dom_id)?;

    let (pe, dom_visible) = resolve_hit_style(svg_node, target_dom_id);
    if pe == PointerEvents::None {
        return None;
    }

    let requires_visible = matches!(
        pe,
        PointerEvents::Auto
            | PointerEvents::Visiblepainted
            | PointerEvents::Visiblefill
            | PointerEvents::Visiblestroke
            | PointerEvents::Visible
    );
    if requires_visible && !dom_visible {
        return None;
    }

    let has_fill = path.fill().is_some();
    let has_stroke = path.stroke().is_some();

    let (test_fill, test_stroke, test_bbox) = match pe {
        PointerEvents::None => return None,
        PointerEvents::Auto | PointerEvents::Visiblepainted | PointerEvents::Painted => {
            (has_fill, has_stroke, false)
        }
        PointerEvents::Visiblefill | PointerEvents::Fill => (true, false, false),
        PointerEvents::Visiblestroke | PointerEvents::Stroke => (false, true, false),
        PointerEvents::Visible | PointerEvents::All => (true, true, false),
        PointerEvents::BoundingBox => (false, false, true),
    };

    if !test_fill && !test_stroke && !test_bbox {
        return None;
    }

    // Fast AABB reject in tree space before inverting transforms or walking path segments.
    let reject_bbox = if test_stroke {
        let sb = path.abs_stroke_bounding_box();
        if has_stroke {
            union_usvg_rect(path.abs_bounding_box(), sb)
        } else {
            // Unstroked path tested with `pointer-events: stroke | all` uses a 1px default stroke.
            expand_rect(path.abs_bounding_box(), 1.0)
        }
    } else {
        path.abs_bounding_box()
    };
    if !rect_contains_point(reject_bbox, ux, uy) {
        return None;
    }

    let inv = path.abs_transform().invert()?;
    let mut pt = tiny_skia_path::Point::from_xy(ux, uy);
    inv.map_point(&mut pt);

    if test_bbox {
        return rect_contains_point(path.bounding_box(), pt.x, pt.y).then_some(target_dom_id);
    }

    if test_fill {
        let rule = path
            .fill()
            .map_or(usvg::FillRule::NonZero, usvg::Fill::rule);
        if point_in_skia_path(path.data(), pt.x, pt.y, rule) {
            return Some(target_dom_id);
        }
    }

    if test_stroke {
        let skia_stroke = path.stroke().map_or_else(
            || tiny_skia_path::Stroke {
                width: 1.0,
                ..Default::default()
            },
            usvg::Stroke::to_tiny_skia,
        );
        if let Some(stroked) = path.data().stroke(&skia_stroke, 1.0) {
            if point_in_skia_path(&stroked, pt.x, pt.y, usvg::FillRule::NonZero) {
                return Some(target_dom_id);
            }
        }
    }

    None
}

fn hit_image(
    svg_node: &Node,
    svg_data: &SvgImageData,
    image: &usvg::Image,
    ux: f32,
    uy: f32,
    use_retarget: Option<NodeId>,
    inherited_dom_id: Option<NodeId>,
) -> Option<NodeId> {
    let target_dom_id = use_retarget
        .or_else(|| svg_data.resolve_dom_node(image.id()))
        .or(inherited_dom_id)?;

    let (pe, dom_visible) = resolve_hit_style(svg_node, target_dom_id);
    if pe == PointerEvents::None {
        return None;
    }
    let requires_visible = matches!(
        pe,
        PointerEvents::Auto
            | PointerEvents::Visiblepainted
            | PointerEvents::Visiblefill
            | PointerEvents::Visiblestroke
            | PointerEvents::Visible
    );
    if requires_visible && (!dom_visible || !image.is_visible()) {
        return None;
    }
    if !rect_contains_point(image.abs_bounding_box(), ux, uy) {
        return None;
    }
    let inv = image.abs_transform().invert()?;
    let mut pt = tiny_skia_path::Point::from_xy(ux, uy);
    inv.map_point(&mut pt);
    let size = image.size();
    (pt.x >= 0.0 && pt.x <= size.width() && pt.y >= 0.0 && pt.y <= size.height())
        .then_some(target_dom_id)
}

fn hit_text(
    svg_node: &Node,
    svg_data: &SvgImageData,
    text: &usvg::Text,
    ux: f32,
    uy: f32,
    use_retarget: Option<NodeId>,
    inherited_dom_id: Option<NodeId>,
) -> Option<NodeId> {
    let target_dom_id = use_retarget
        .or_else(|| svg_data.resolve_dom_node(text.id()))
        .or(inherited_dom_id)?;

    let (pe, dom_visible) = resolve_hit_style(svg_node, target_dom_id);
    if pe == PointerEvents::None {
        return None;
    }
    let requires_visible = matches!(
        pe,
        PointerEvents::Auto
            | PointerEvents::Visiblepainted
            | PointerEvents::Visiblefill
            | PointerEvents::Visiblestroke
            | PointerEvents::Visible
    );
    if requires_visible && !dom_visible {
        return None;
    }

    if !rect_contains_point(text.abs_stroke_bounding_box(), ux, uy)
        && !rect_contains_point(text.abs_bounding_box(), ux, uy)
    {
        return None;
    }

    if pe == PointerEvents::BoundingBox {
        let inv = text.abs_transform().invert()?;
        let mut pt = tiny_skia_path::Point::from_xy(ux, uy);
        inv.map_point(&mut pt);
        return rect_contains_point(text.bounding_box(), pt.x, pt.y).then_some(target_dom_id);
    }

    // Text glyphs are already flattened into `usvg::Path` outlines by `usvg`;
    // hitting any glyph attributes the event to the owning `<text>` (or `<use>`) element.
    hit_group(
        svg_node,
        svg_data,
        text.flattened(),
        ux,
        uy,
        Some(target_dom_id),
        Some(target_dom_id),
    )
}

fn point_in_clip_path(
    clip: &usvg::ClipPath,
    group_abs_transform: usvg::Transform,
    ux: f32,
    uy: f32,
) -> bool {
    if let Some(parent_clip) = clip.clip_path() {
        if !point_in_clip_path(parent_clip, group_abs_transform, ux, uy) {
            return false;
        }
    }
    let clip_base = group_abs_transform.pre_concat(clip.transform());
    point_in_clip_group(clip.root(), clip_base, ux, uy)
}

fn point_in_clip_group(
    group: &usvg::Group,
    clip_base: usvg::Transform,
    ux: f32,
    uy: f32,
) -> bool {
    for child in group.children() {
        match child {
            usvg::Node::Path(p) => {
                let full_ts = clip_base.pre_concat(p.abs_transform());
                if let Some(inv) = full_ts.invert() {
                    let mut pt = tiny_skia_path::Point::from_xy(ux, uy);
                    inv.map_point(&mut pt);
                    if rect_contains_point(p.bounding_box(), pt.x, pt.y) {
                        let rule = p.fill().map_or(usvg::FillRule::NonZero, usvg::Fill::rule);
                        if point_in_skia_path(p.data(), pt.x, pt.y, rule) {
                            return true;
                        }
                    }
                }
            }
            usvg::Node::Group(g) => {
                if point_in_clip_group(g, clip_base, ux, uy) {
                    return true;
                }
            }
            usvg::Node::Text(t) => {
                if point_in_clip_group(t.flattened(), clip_base, ux, uy) {
                    return true;
                }
            }
            usvg::Node::Image(_) => {}
        }
    }
    false
}

#[inline]
fn expand_rect(r: usvg::Rect, pad: f32) -> usvg::Rect {
    usvg::Rect::from_ltrb(
        r.left() - pad,
        r.top() - pad,
        r.right() + pad,
        r.bottom() + pad,
    )
    .unwrap_or(r)
}

/// Exact analytical point-in-fill test via `kurbo::BezPath::winding` (handles
/// lines, quadratics, and cubics without polygon-flattening artifacts).
fn point_in_skia_path(
    path: &tiny_skia_path::Path,
    x: f32,
    y: f32,
    rule: usvg::FillRule,
) -> bool {
    let mut bez = BezPath::new();
    for seg in path.segments() {
        match seg {
            tiny_skia_path::PathSegment::MoveTo(p) => {
                bez.move_to(Point::new(p.x as f64, p.y as f64));
            }
            tiny_skia_path::PathSegment::LineTo(p) => {
                bez.line_to(Point::new(p.x as f64, p.y as f64));
            }
            tiny_skia_path::PathSegment::QuadTo(p1, p2) => {
                bez.quad_to(
                    Point::new(p1.x as f64, p1.y as f64),
                    Point::new(p2.x as f64, p2.y as f64),
                );
            }
            tiny_skia_path::PathSegment::CubicTo(p1, p2, p3) => {
                bez.curve_to(
                    Point::new(p1.x as f64, p1.y as f64),
                    Point::new(p2.x as f64, p2.y as f64),
                    Point::new(p3.x as f64, p3.y as f64),
                );
            }
            tiny_skia_path::PathSegment::Close => {
                bez.close_path();
            }
        }
    }
    let winding = bez.winding(Point::new(x as f64, y as f64));
    match rule {
        usvg::FillRule::NonZero => winding != 0,
        usvg::FillRule::EvenOdd => (winding & 1) != 0,
    }
}
