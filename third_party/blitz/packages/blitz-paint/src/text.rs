use anyrender::{
    PaintScene,
    filters::{Filter, FilterEffect},
};
use blitz_dom::{BaseDocument, NodeId, node::TextBrush, util::ToColorColor};
use kurbo::{Affine, BezPath, Cap, Circle, Insets, Rect, Stroke, Vec2};
use parley::{Affinity, Cursor, Layout, Line, PositionedLayoutItem, Selection};
use peniko::{Fill, Mix, StyleRef};
use std::collections::HashMap;
use std::sync::Arc;
use style::properties::generated::longhands::text_decoration_style::computed_value::T as TextDecorationStyle;
use style::values::computed::{
    BorderCornerRadius, CSSPixelLength, Length, LengthPercentage, TextDecorationLength,
    TextDecorationLine, TextUnderlinePosition,
};
use style::values::generics::text::{GenericTextDecorationInset, GenericTextDecorationLength};
use style::values::specified::svg::PaintOrder;

use crate::color::{Color, ToColorColor as _};
use crate::kurbo_css::{CssBox, Edge, NonUniformRoundedRectRadii};
use crate::{FONT_EMBOLDEN_ENABLED, SELECTION_COLOR};

struct InlineBoxFragment {
    line_idx: usize,
    node_id: NodeId,
    depth: usize,
    min_x: f64,
    max_x: f64,
    own_font_y: Option<(f64, f64)>,
    first_font_y: (f64, f64),
}

/// Draw backgrounds and borders of non-atomic inline elements (e.g. `<mark>`,
/// `<span style="background: ...; padding: ...; border: ...; border-radius: ...">`).
///
/// Follows CSS 2.1 §10.6.1 & CSS Backgrounds and Borders Level 3 §3.5
/// (`box-decoration-break: slice`):
/// - Ancestor inline elements paint before their inline descendants (outer to inner).
/// - Consecutive runs of the same inline element on a line are merged into a single
///   line fragment so translucent backgrounds do not double-blend and `border-radius`
///   applies cleanly to the fragment rather than individual glyph runs.
/// - Vertical padding and border expand symmetrically on every fragment; horizontal
///   start padding/border/radii apply on the element's first line fragment and
///   horizontal end padding/border/radii apply on its last line fragment.
///
/// The inline root's own box is painted separately as a normal block box and skipped here.
pub(crate) fn draw_inline_backgrounds<'a>(
    scene: &mut impl PaintScene,
    lines: impl Iterator<Item = Line<'a, TextBrush>>,
    doc: &BaseDocument,
    transform: Affine,
    layout_scale: f64,
    inline_root_id: NodeId,
) {
    let cb_width = doc
        .get_node(inline_root_id)
        .map_or(0.0, |n| n.final_layout().content_box_width());
    let cb_width_len = CSSPixelLength::new(cb_width);

    let mut fragments: Vec<InlineBoxFragment> = Vec::new();
    let mut line_spans: HashMap<NodeId, (usize, usize)> = HashMap::new();
    let mut path_scratch: Vec<NodeId> = Vec::new();

    for (line_idx, line) in lines.enumerate() {
        let line_frag_start = fragments.len();
        for item in line.items() {
            let PositionedLayoutItem::GlyphRun(glyph_run) = item else {
                continue;
            };

            let run_node_id = glyph_run.style().brush.id;
            if run_node_id == inline_root_id {
                continue;
            }

            path_scratch.clear();
            let mut walk_id = Some(run_node_id);
            while let Some(node_id) = walk_id {
                if node_id == inline_root_id {
                    break;
                }
                let Some(node) = doc.get_node(node_id) else {
                    break;
                };
                if node.is_non_atomic_inline() {
                    path_scratch.push(node_id);
                } else if !node.is_text_node()
                    && !node
                        .primary_styles()
                        .is_some_and(|s| s.clone_display().is_contents())
                {
                    // Stop at any block / atomic box boundary outside the inline
                    // formatting context (e.g. when `inline_root_id` is an
                    // anonymous block wrapping inline children of a styled block).
                    break;
                }
                walk_id = node.layout_parent.get().or(node.parent);
            }
            if path_scratch.is_empty() {
                continue;
            }
            path_scratch.reverse();

            let metrics = glyph_run.run().font_metrics();
            let x0 = glyph_run.offset() as f64;
            let x1 = x0 + glyph_run.advance() as f64;
            let baseline = glyph_run.baseline() as f64;
            let font_y = (baseline - metrics.ascent as f64, baseline + metrics.descent as f64);

            for (depth, &node_id) in path_scratch.iter().enumerate() {
                let Some(styles) = doc.get_node(node_id).and_then(|node| node.primary_styles())
                else {
                    continue;
                };
                if styles.clone_display().is_contents() {
                    continue;
                }

                let current_color = styles.clone_color();
                let bg_alpha = styles
                    .get_background()
                    .background_color
                    .resolve_to_absolute(&current_color)
                    .as_srgb_color()
                    .components[3];
                let border = styles.get_border();
                let has_border = (!border.border_top_style.none_or_hidden()
                    && border.border_top_width.0.to_f64_px() > 0.0)
                    || (!border.border_right_style.none_or_hidden()
                        && border.border_right_width.0.to_f64_px() > 0.0)
                    || (!border.border_bottom_style.none_or_hidden()
                        && border.border_bottom_width.0.to_f64_px() > 0.0)
                    || (!border.border_left_style.none_or_hidden()
                        && border.border_left_width.0.to_f64_px() > 0.0);
                if bg_alpha <= 0.0 && !has_border {
                    continue;
                }

                line_spans
                    .entry(node_id)
                    .and_modify(|(first, last)| {
                        *first = (*first).min(line_idx);
                        *last = (*last).max(line_idx);
                    })
                    .or_insert((line_idx, line_idx));

                if let Some(frag) = fragments[line_frag_start..]
                    .iter_mut()
                    .find(|f| f.node_id == node_id)
                {
                    frag.min_x = frag.min_x.min(x0);
                    frag.max_x = frag.max_x.max(x1);
                    if node_id == run_node_id && frag.own_font_y.is_none() {
                        frag.own_font_y = Some(font_y);
                    }
                } else {
                    fragments.push(InlineBoxFragment {
                        line_idx,
                        node_id,
                        depth,
                        min_x: x0,
                        max_x: x1,
                        own_font_y: (node_id == run_node_id).then_some(font_y),
                        first_font_y: font_y,
                    });
                }
            }
        }
    }

    if fragments.is_empty() {
        return;
    }

    // Paint outer inline ancestors before inner inline descendants (CSS 2.1 Appendix E).
    fragments.sort_by_key(|f| (f.depth, f.line_idx));

    for frag in &fragments {
        let Some(styles) = doc
            .get_node(frag.node_id)
            .and_then(|node| node.primary_styles())
        else {
            continue;
        };
        let &(first_line, last_line) = line_spans
            .get(&frag.node_id)
            .unwrap_or(&(frag.line_idx, frag.line_idx));
        let is_first = frag.line_idx == first_line;
        let is_last = frag.line_idx == last_line;

        let padding = styles.get_padding();
        let pad_top = padding.padding_top.0.resolve(cb_width_len).px() as f64 * layout_scale;
        let pad_bottom = padding.padding_bottom.0.resolve(cb_width_len).px() as f64 * layout_scale;
        let pad_left = if is_first {
            padding.padding_left.0.resolve(cb_width_len).px() as f64 * layout_scale
        } else {
            0.0
        };
        let pad_right = if is_last {
            padding.padding_right.0.resolve(cb_width_len).px() as f64 * layout_scale
        } else {
            0.0
        };

        let s_border = styles.get_border();
        let bdr_top = if s_border.border_top_style.none_or_hidden() {
            0.0
        } else {
            s_border.border_top_width.0.to_f64_px() * layout_scale
        };
        let bdr_bottom = if s_border.border_bottom_style.none_or_hidden() {
            0.0
        } else {
            s_border.border_bottom_width.0.to_f64_px() * layout_scale
        };
        let bdr_left = if is_first && !s_border.border_left_style.none_or_hidden() {
            s_border.border_left_width.0.to_f64_px() * layout_scale
        } else {
            0.0
        };
        let bdr_right = if is_last && !s_border.border_right_style.none_or_hidden() {
            s_border.border_right_width.0.to_f64_px() * layout_scale
        } else {
            0.0
        };

        let (font_top, font_bottom) = frag.own_font_y.unwrap_or(frag.first_font_y);
        let border_box = Rect::new(
            frag.min_x - pad_left - bdr_left,
            font_top - pad_top - bdr_top,
            frag.max_x + pad_right + bdr_right,
            font_bottom + pad_bottom + bdr_bottom,
        );
        if border_box.width() <= 0.0 || border_box.height() <= 0.0 {
            continue;
        }

        let resolve_w = CSSPixelLength::new((border_box.width() / layout_scale) as f32);
        let resolve_h = CSSPixelLength::new((border_box.height() / layout_scale) as f32);
        let resolve_radii = |radius: &BorderCornerRadius| -> Vec2 {
            Vec2 {
                x: layout_scale * radius.0.width.0.resolve(resolve_w).px() as f64,
                y: layout_scale * radius.0.height.0.resolve(resolve_h).px() as f64,
            }
        };
        let border_radii = NonUniformRoundedRectRadii {
            top_left: if is_first {
                resolve_radii(&s_border.border_top_left_radius)
            } else {
                Vec2::ZERO
            },
            bottom_left: if is_first {
                resolve_radii(&s_border.border_bottom_left_radius)
            } else {
                Vec2::ZERO
            },
            top_right: if is_last {
                resolve_radii(&s_border.border_top_right_radius)
            } else {
                Vec2::ZERO
            },
            bottom_right: if is_last {
                resolve_radii(&s_border.border_bottom_right_radius)
            } else {
                Vec2::ZERO
            },
        };

        let css_box = CssBox::new(
            border_box,
            Insets::new(bdr_left, bdr_top, bdr_right, bdr_bottom),
            Insets::new(pad_left, pad_top, pad_right, pad_bottom),
            0.0,
            border_radii,
        );

        let current_color = styles.clone_color();
        let bg_color = styles
            .get_background()
            .background_color
            .resolve_to_absolute(&current_color)
            .as_srgb_color();
        if bg_color.components[3] > 0.0 {
            if css_box.has_border_radius() {
                scene.fill(
                    Fill::NonZero,
                    transform,
                    bg_color,
                    None,
                    &css_box.border_box_path(),
                );
            } else {
                scene.fill(Fill::NonZero, transform, bg_color, None, &css_box.border_box);
            }
        }

        let edges = [
            (Edge::Top, bdr_top, &s_border.border_top_color),
            (Edge::Right, bdr_right, &s_border.border_right_color),
            (Edge::Bottom, bdr_bottom, &s_border.border_bottom_color),
            (Edge::Left, bdr_left, &s_border.border_left_color),
        ];
        for (edge, width, color) in edges {
            if width <= 0.0 {
                continue;
            }
            let edge_color = color.resolve_to_absolute(&current_color).as_srgb_color();
            if edge_color.components[3] <= 0.0 {
                continue;
            }
            scene.fill(
                Fill::NonZero,
                transform,
                edge_color,
                None,
                &css_box.border_edge_shape(edge),
            );
        }
    }
}

/// Per-font-face cache of the OS/2 `usWinAscent / unitsPerEm` ratio, keyed by the font
/// blob's unique id and face index. `None` is cached for fonts without a usable OS/2 or
/// head table so they aren't re-parsed either.
type WinAscentCache = HashMap<(u64, u32), Option<f32>>;

/// The font's OS/2 `usWinAscent`, in the same (device) pixels as `font_size`.
///
/// This is the ascent browsers use as the top of the "em box" when positioning overlines. It
/// is typically taller than the hhea ascent Parley exposes via [`parley::layout::run::RunMetrics`].
/// Returns `None` when the font has no OS/2 table.
fn win_ascent(cache: &mut WinAscentCache, font: &parley::FontData, font_size: f32) -> Option<f32> {
    let ratio = *cache
        .entry((font.data.id(), font.index))
        .or_insert_with(|| win_ascent_ratio(font));
    Some(ratio? * font_size)
}

/// The unitless `usWinAscent / unitsPerEm` ratio for a font face, or `None` when the font
/// has no usable head/OS/2 table.
fn win_ascent_ratio(font: &parley::FontData) -> Option<f32> {
    use skrifa::raw::{FontRef, TableProvider as _};
    let font_ref = FontRef::from_index(font.data.as_ref(), font.index).ok()?;
    let units_per_em = font_ref.head().ok()?.units_per_em();
    let win_ascent = font_ref.os2().ok()?.us_win_ascent();
    Some(win_ascent as f32 / units_per_em as f32)
}

/// Mirrors Blink's `SelectBestDashGap`: choose the gap length (as close as possible to
/// `gap_length`) that fits a whole number of `dash_length` dashes across `stroke_length`,
/// so dashes are evenly distributed and a dash lands at each end of the line.
fn select_best_dash_gap(stroke_length: f64, dash_length: f64, gap_length: f64) -> f64 {
    let available_length = stroke_length + gap_length;
    let min_num_dashes = (available_length / (dash_length + gap_length)).floor();
    let max_num_dashes = min_num_dashes + 1.0;
    let min_num_gaps = min_num_dashes - 1.0;
    let max_num_gaps = max_num_dashes - 1.0;
    if min_num_gaps < 1.0 {
        return gap_length;
    }
    let min_gap = (stroke_length - min_num_dashes * dash_length) / min_num_gaps;
    let max_gap = (stroke_length - max_num_dashes * dash_length) / max_num_gaps;
    if max_gap <= 0.0 || (min_gap - gap_length).abs() < (max_gap - gap_length).abs() {
        min_gap
    } else {
        max_gap
    }
}

/// A text decoration resolved from a single "decorating box" (an element that
/// sets `text-decoration-line`), ready to be drawn over a glyph run. Because the
/// `text-decoration-*` properties do not inherit, decorations are propagated from
/// ancestors rather than inherited, so a run may be covered by several of these.
///
/// Only the run-independent (style-derived) values are stored here so an instance
/// can be cached on the ancestor stack and reused across every run within the same
/// decorating box. The `text-decoration-inset` and `text-underline-offset` values
/// depend on the run's advance/font-size and are resolved lazily when drawing.
#[derive(Clone)]
struct ResolvedDecoration {
    line: TextDecorationLine,
    style: TextDecorationStyle,
    color: Color,
    thickness: TextDecorationLength,
    /// `text-underline-offset`; `None` for `auto`. Resolved per run.
    underline_offset: Option<LengthPercentage>,
    /// Whether `text-underline-position: under` is in effect.
    underline_under: bool,
    /// Whether `text-underline-position: from-font` is in effect.
    underline_from_font: bool,
    /// `text-decoration-inset`. Resolved per run.
    inset: GenericTextDecorationInset<LengthPercentage>,
}

/// An element on the current ancestor path (inline root -> run node), caching the
/// values resolved from its computed style so descending into the same node across
/// consecutive runs doesn't re-resolve them.
struct DecorationStackEntry {
    node_id: NodeId,
    /// This node's (inherited) text colour, used for the glyphs of runs whose
    /// innermost node is this one.
    text_color: Color,
    /// The decoration this node introduces as a decorating box, if any.
    decoration: Option<ResolvedDecoration>,
}

/// Resolve the cached style values for a single node into a [`DecorationStackEntry`].
fn resolve_decoration_entry(doc: &BaseDocument, node_id: NodeId) -> DecorationStackEntry {
    let node = doc.get_node(node_id);
    let Some(styles) = node.and_then(|node| node.primary_styles()) else {
        return DecorationStackEntry {
            node_id,
            text_color: Color::BLACK,
            decoration: None,
        };
    };

    let itext = styles.get_inherited_text();
    let text = styles.get_text();
    // Layout-only boxes cache inherited color when built. Generated pseudo-elements
    // use the same node kind but have their own computed color.
    let mut owner = node;
    while let Some(anonymous) = owner.filter(|node| node.is_anonymous()) {
        let parent = anonymous.parent.and_then(|id| doc.get_node(id));
        if parent.is_some_and(|parent| {
            parent.before() == Some(anonymous.id) || parent.after() == Some(anonymous.id)
        }) {
            break;
        }
        owner = parent;
    }
    let text_color = owner
        .and_then(|node| node.primary_styles())
        .map_or_else(|| itext.color.as_color_color(), |style| style.clone_color().as_color_color());

    let drawn_lines = TextDecorationLine::UNDERLINE
        | TextDecorationLine::OVERLINE
        | TextDecorationLine::LINE_THROUGH;
    let line = text.text_decoration_line;
    // Decorations propagate through the box tree, and a `display: contents` element
    // generates no box, so its decorations have no effect on descendants.
    let is_contents = styles.clone_display().is_contents();
    let decoration = (!is_contents && line.intersects(drawn_lines)).then(|| {
        // `text-decoration-color: currentColor` (the initial value) resolves against
        // the decorating box's own colour, not the descendant run's.
        let color = text
            .text_decoration_color
            .as_absolute()
            .map(ToColorColor::as_color_color)
            .unwrap_or(text_color);

        ResolvedDecoration {
            line,
            style: text.text_decoration_style,
            color,
            thickness: text.text_decoration_thickness.clone(),
            underline_offset: itext.text_underline_offset.non_auto(),
            underline_under: itext
                .text_underline_position
                .contains(TextUnderlinePosition::UNDER),
            underline_from_font: itext
                .text_underline_position
                .contains(TextUnderlinePosition::FROM_FONT),
            inset: text.text_decoration_inset.clone(),
        }
    });

    DecorationStackEntry {
        node_id,
        text_color,
        decoration,
    }
}

/// The run-dependent geometry used to position and size a decoration, captured from a
/// single glyph run. Firefox draws a decoration once for the whole decorating box using
/// the box's own font, so we prefer the values from a run whose innermost node *is* the
/// decorating box (its own text), falling back to the first run it covers.
#[derive(Clone)]
struct DecorationRunGeometry {
    /// The baseline the decoration is positioned from (the run's own, `vertical-align`
    /// shifted, baseline).
    baseline: f32,
    ascent: f32,
    descent: f32,
    underline_offset: f32,
    underline_size: f32,
    strikethrough_size: f32,
    font: parley::FontData,
    font_size: f32,
    css_font_size: f64,
}

/// A decoration accumulated across the runs of a single line for one decorating box.
///
/// The `text-decoration-*` properties describe the whole box, so we gather the horizontal
/// extent it covers on the line (`min_x`/`max_x`) and the font geometry to draw with, then
/// paint a single line spanning the box rather than one segment per run.
struct LineDecoration {
    node_id: NodeId,
    deco: ResolvedDecoration,
    min_x: f64,
    max_x: f64,
    /// Geometry from a run whose innermost node is the decorating box itself.
    own: Option<DecorationRunGeometry>,
    /// Geometry from the first run the box covers (fallback when it has no own text on
    /// this line, e.g. it only wraps differently-sized descendants).
    first: Option<DecorationRunGeometry>,
}

/// Reusable scratch storage for drawing text across all inline formatting contexts in a
/// document. The vectors are cleared between uses without releasing their allocations.
#[derive(Default)]
pub(crate) struct DrawTextContext {
    stack: Vec<DecorationStackEntry>,
    path_scratch: Vec<NodeId>,
    deco_boxes: Vec<LineDecoration>,
    win_ascent_ratios: WinAscentCache,
}

/// Resolve the CSS `text-decoration-thickness` to a device-pixel size.
///
/// - Percentages are resolved against the font size,
/// - `from-font` uses the metrics from Parley,
/// - `auto` uses a thickness of `font-size / 10` (minimum: 1px).
///
/// The result is floored to a whole number of device pixels (minimum 1), matching
/// browsers, which snap decoration thickness to whole pixels.
fn decoration_size(
    thickness: &TextDecorationLength,
    metric_size: f32,
    css_font_size: f64,
    scale: f64,
) -> f32 {
    (match thickness {
        GenericTextDecorationLength::LengthPercentage(lp) => {
            lp.resolve(Length::new(css_font_size as f32)).px() as f64 * scale
        }
        GenericTextDecorationLength::FromFont => metric_size as f64,
        GenericTextDecorationLength::Auto => (css_font_size / 10.0).max(1.0) * scale,
    })
    .floor()
    .max(1.0) as f32
}

/// Draws a single decoration line of the given `text-decoration-style` spanning
/// `[x0, x0 + width]`. `baseline` is the line's baseline and `offset` positions the line
/// relative to it (`y = baseline - offset + size / 2`, growing downward). Geometry is built
/// explicitly (rather than relying on backend dash support) so it renders consistently
/// across renderers.
///
/// `double_dir` points away from the text (`+1` = down, `-1` = up) and is used to place the
/// second line of a `double` decoration.
#[allow(clippy::too_many_arguments)]
fn draw_decoration_line(
    scene: &mut impl PaintScene,
    transform: Affine,
    scale: f64,
    x0: f64,
    width: f64,
    baseline: f32,
    offset: f32,
    size: f32,
    brush: &anyrender::Paint,
    double_dir: f64,
    deco_style: TextDecorationStyle,
    inset_start: f64,
    inset_end: f64,
) {
    // Inset the line from the box's start/end edges (assumes LTR: start is the left edge).
    // Negative insets extend the line past the text.
    let x = x0 + inset_start;
    let w = width - inset_start - inset_end;
    if w <= 0.0 {
        return;
    }
    let y = (baseline - offset + size / 2.0) as f64;
    let size = size as f64;
    let butt_stroke = Stroke::new(size).with_caps(Cap::Butt);

    match deco_style {
        TextDecorationStyle::MozNone => {
            // no line. Equivalent to `text-decoration-line: none`
        }
        // `solid`
        TextDecorationStyle::Solid => {
            let line = kurbo::Line::new((x, y), (x + w, y));
            scene.stroke(&butt_stroke, transform, brush, None, &line);
        }
        // Two lines, each `size` thick, separated by a 1px (CSS) gap. This
        // matches Chrome, where the second line is offset by `thickness + 1px`
        // and sits further from the text (below for underline, above for
        // overline).
        TextDecorationStyle::Double => {
            let one_css_px = scale;
            for cy in [y, y + double_dir * (size + one_css_px)] {
                let line = kurbo::Line::new((x, cy), (x + w, cy));
                scene.stroke(&butt_stroke, transform, brush, None, &line);
            }
        }
        // Round dots (diameter = line thickness) spaced one dot apart.
        TextDecorationStyle::Dotted => {
            let radius = size / 2.0;
            let step = 2.0 * size;
            let mut cx = x + radius;
            while cx <= x + w - radius {
                let dot = Circle::new((cx, y), radius);
                scene.fill(Fill::NonZero, transform, brush, None, &dot);
                cx += step;
            }
        }
        // Dashes as filled rectangles. Dash/gap lengths are relative to the
        // thickness (matching Blink): thinner lines use proportionally longer
        // dashes and gaps so they don't read as dotted or solid.
        TextDecorationStyle::Dashed => {
            let (dash_ratio, gap_ratio) = if size >= 3.0 { (2.0, 1.0) } else { (3.0, 2.0) };
            let dash = size * dash_ratio;
            let nominal_gap = size * gap_ratio;
            // Nudge the gap so a whole number of dashes fits the run evenly.
            let gap = if w > 2.0 * dash {
                select_best_dash_gap(w, dash, nominal_gap)
            } else {
                nominal_gap
            };
            let mut dx = x;
            while dx < x + w {
                let end = (dx + dash).min(x + w);
                let rect = Rect::new(dx, y - size / 2.0, end, y + size / 2.0);
                scene.fill(Fill::NonZero, transform, brush, None, &rect);
                dx += dash + gap;
            }
        }
        // A squiggle built from alternating quadratic Béziers.
        TextDecorationStyle::Wavy => {
            let amplitude = size;
            let half_wave = (2.0 * size).max(1.0);
            let mut path = BezPath::new();
            path.move_to((x, y));
            let mut px = x;
            let mut up = true;
            while px < x + w {
                let nx = (px + half_wave).min(x + w);
                // A quad Bézier reaches half the control-point offset at its
                // midpoint, so use `2 * amplitude` to hit the target peak.
                let ctrl_y = if up {
                    y - 2.0 * amplitude
                } else {
                    y + 2.0 * amplitude
                };
                path.quad_to(((px + nx) / 2.0, ctrl_y), (nx, y));
                px = nx;
                up = !up;
            }
            let stroke = Stroke::new(size).with_caps(Cap::Round);
            scene.stroke(&stroke, transform, brush, None, &path);
        }
    }
}

/// Paint the decorations accumulated for one line, one line per decorating box.
fn flush_line_decorations(
    scene: &mut impl PaintScene,
    transform: Affine,
    scale: f64,
    deco_boxes: &[LineDecoration],
    win_ascent_ratios: &mut WinAscentCache,
    inline_root_id: NodeId,
    line_baseline: f32,
) {
    // Draw innermost boxes first so ancestors' decorations paint on top, matching the
    // per-run drawing order this replaced (`stack.iter().rev()`).
    for acc in deco_boxes.iter().rev() {
        let deco = &acc.deco;
        // Prefer the decorating box's own font; fall back to the first run it covers.
        let geom = match (&acc.own, &acc.first) {
            (Some(own), _) => own.clone(),
            (None, Some(first)) => {
                let mut geom = first.clone();
                // A descendant run's baseline may be shifted by `vertical-align`, but the
                // decoration is positioned from the decorating box's own baseline. For the
                // inline root that is the line's baseline.
                if acc.node_id == inline_root_id {
                    geom.baseline = line_baseline;
                }
                geom
            }
            (None, None) => continue,
        };
        let geom = &geom;
        let width = acc.max_x - acc.min_x;
        if width <= 0.0 {
            continue;
        }
        let brush = anyrender::Paint::from(deco.color);

        // `text-decoration-inset` shortens (or, when negative, extends) the line from the
        // inline-start/end edges. Percentages resolve against the decoration line length
        // (the box's total advance on this line); `auto` is no inset.
        let (inset_start, inset_end) = match &deco.inset {
            GenericTextDecorationInset::LengthPercentage { start, end } => {
                // The extent is in device pixels; convert to CSS pixels so the resolved
                // result can be scaled back.
                let line_length = Length::new((width / scale) as f32);
                (
                    start.resolve(line_length).px() as f64 * scale,
                    end.resolve(line_length).px() as f64 * scale,
                )
            }
            GenericTextDecorationInset::Auto => (0.0, 0.0),
        };

        if deco.line.contains(TextDecorationLine::UNDERLINE) {
            let size = decoration_size(
                &deco.thickness,
                geom.underline_size,
                geom.css_font_size,
                scale,
            );

            // `text-underline-offset` moves the underline away from the text. `auto` keeps
            // the font's suggested position; otherwise it resolves against the font size
            // (percentages relative to 1em).
            let extra_underline_offset = deco
                .underline_offset
                .as_ref()
                .map(|lp| lp.resolve(Length::new(geom.css_font_size as f32)).px() as f64 * scale)
                .unwrap_or(0.0);

            // `text-underline-position: under` places the underline below the glyph box
            // (below descenders) rather than at the font's suggested position near the
            // alphabetic baseline. We anchor the top of the line at the descent so it clears
            // descending glyphs like "gqy".
            // An explicit offset under `auto` is taken from the alphabetic
            // baseline, as CSS and Chrome have it, not from the auto gap.
            let base_offset = if deco.underline_under {
                -geom.descent
            } else if deco.underline_offset.is_some() && !deco.underline_from_font {
                0.0
            } else {
                geom.underline_offset
            };
            let offset = base_offset - extra_underline_offset as f32;

            // A `double` underline extends downward, away from the text.
            draw_decoration_line(
                scene,
                transform,
                scale,
                acc.min_x,
                width,
                geom.baseline,
                offset,
                size,
                &brush,
                1.0,
                deco.style,
                inset_start,
                inset_end,
            );
        }
        if deco.line.contains(TextDecorationLine::OVERLINE) {
            // Fonts don't provide a dedicated overline metric, so reuse the underline
            // thickness. The line sits at the top of the "em box": its lower edge rests on
            // the ascent so it clears the glyphs, and it extends upward from there.
            //
            // Browsers use the OS/2 `usWinAscent` for this edge, which is taller than the
            // hhea-based ascent Parley reports; using the smaller value would draw the
            // overline too low. Fall back to Parley's ascent for fonts without a usable
            // OS/2 table.
            let size = decoration_size(
                &deco.thickness,
                geom.underline_size,
                geom.css_font_size,
                scale,
            );
            let ascent =
                win_ascent(win_ascent_ratios, &geom.font, geom.font_size).unwrap_or(geom.ascent);
            let offset = ascent + size;

            // A `double` overline extends upward, away from the text.
            draw_decoration_line(
                scene,
                transform,
                scale,
                acc.min_x,
                width,
                geom.baseline,
                offset,
                size,
                &brush,
                -1.0,
                deco.style,
                inset_start,
                inset_end,
            );
        }
        if deco.line.contains(TextDecorationLine::LINE_THROUGH) {
            let size = decoration_size(
                &deco.thickness,
                geom.strikethrough_size,
                geom.css_font_size,
                scale,
            );

            // Centre the line-through a third of the ascent above the baseline, matching
            // Chrome (which places it `2/3 * ascent` below the text-top). Parley's
            // `strikethrough_offset` (the font's `yStrikeoutPosition`) sits lower and would
            // draw the line too close to the baseline.
            let ascent =
                win_ascent(win_ascent_ratios, &geom.font, geom.font_size).unwrap_or(geom.ascent);
            let offset = ascent / 3.0 + size / 2.0;

            draw_decoration_line(
                scene,
                transform,
                scale,
                acc.min_x,
                width,
                geom.baseline,
                offset,
                size,
                &brush,
                1.0,
                deco.style,
                inset_start,
                inset_end,
            );
        }
    }
}

/// Whether glyph outlines should undergo TrueType/auto grid-fitting during rasterization.
///
/// Unhinted outlines preserve true cap heights and optical overshoots matching Parley's
/// unhinted layout metrics and modern HiDPI / game UI engines (CoreText, Skia, Flutter).
/// Synthetic emboldening (`embolden != 0`) keeps pixel-space rasterization (`hint = true`)
/// because `glifo 0.4` expands unhinted outlines in `upem` cache space rather than device pixels.
#[inline]
pub(crate) fn should_hint_glyphs(embolden: kurbo::Vec2) -> bool {
    embolden != kurbo::Vec2::ZERO
}

fn glyph_embolden(font_size: f32, scale: f64, synthesize_bold: bool) -> kurbo::Vec2 {
    // Parley resolves real weight faces/axes first. Its synthesis request is
    // used only when the prepared font has no matching bold face.
    if synthesize_bold {
        // Match Skia's SkScalerContext::computeFakeBoldScale: total horizontal stroke
        // expansion interpolates linearly from 1/24 (<= 9 CSS px) to 1/32 (>= 36 CSS px).
        // `kurbo::expand_path` offsets each side by `amount`, so per-side radius is half
        // of total expansion, with gentler vertical expansion to preserve cap height.
        let css_size = (f64::from(font_size) / scale.max(1e-3)).clamp(9.0, 36.0);
        let t = (css_size - 9.0) / (36.0 - 9.0);
        let total_factor = (1.0 / 24.0) + ((1.0 / 32.0) - (1.0 / 24.0)) * t;
        let rx = f64::from(font_size) * total_factor * 0.5;
        let ry = rx * 0.5;
        kurbo::Vec2::new(rx, ry)
    } else if FONT_EMBOLDEN_ENABLED {
        let fs = f64::from(font_size) / scale;
        kurbo::Vec2::new((0.015125 * fs).min(0.3), (0.0121 * fs).min(0.3))
    } else {
        kurbo::Vec2::default()
    }
}

pub(crate) fn stroke_text<'a>(
    scene: &mut impl PaintScene,
    lines: impl Iterator<Item = Line<'a, TextBrush>> + Clone,
    doc: &BaseDocument,
    transform: Affine,
    scale: f64,
    layout_scale: f64,
    inline_root_id: NodeId,
    context: &mut DrawTextContext,
) {
    let layout_to_device = scale / layout_scale.max(1e-6);
    let layout_to_device_f32 = layout_to_device as f32;

    // Shadows inherit with the run's computed style. Paint every shadow before
    // the foreground glyphs (including later runs/lines), with the first CSS
    // shadow on top. Offsets/blur are CSS pixels; Parley's positions are in
    // `layout_scale` units and scaled into device pixels via `layout_to_device`.
    let shadow_count = lines
        .clone()
        .flat_map(|line| line.items())
        .filter_map(|item| {
            let PositionedLayoutItem::GlyphRun(run) = item else {
                return None;
            };
            doc.get_node(run.style().brush.id)?
                .primary_styles()
                .map(|styles| styles.clone_text_shadow().0.len())
        })
        .max()
        .unwrap_or(0);
    for index in (0..shadow_count).rev() {
        for line in lines.clone() {
            for item in line.items() {
                let PositionedLayoutItem::GlyphRun(glyph_run) = item else {
                    continue;
                };
                let Some(styles) = doc
                    .get_node(glyph_run.style().brush.id)
                    .and_then(|node| node.primary_styles())
                else {
                    continue;
                };
                let shadows = styles.clone_text_shadow();
                let Some(shadow) = shadows.0.get(index) else {
                    continue;
                };
                let color = shadow
                    .color
                    .resolve_to_absolute(&styles.clone_color())
                    .as_color_color();
                let run = glyph_run.run();
                let font_size = run.font_size() * layout_to_device_f32;
                let metrics = run.font_metrics();
                let shadow_transform = transform
                    * Affine::translate((
                        f64::from(shadow.horizontal.px()) * scale,
                        f64::from(shadow.vertical.px()) * scale,
                    ));
                // CSS shadow blur radius corresponds to twice Gaussian sigma.
                let sigma = f64::from(shadow.blur.px()) * scale / 2.0;
                if sigma > 0.0 {
                    let filter = Filter::single(FilterEffect::blur(sigma as f32));
                    let outset = f64::from(font_size) + sigma * 3.0;
                    let clip = Rect::new(
                        f64::from(glyph_run.offset()) * layout_to_device - outset,
                        f64::from(glyph_run.baseline() - metrics.ascent) * layout_to_device - outset,
                        f64::from(glyph_run.offset() + glyph_run.advance()) * layout_to_device + outset,
                        f64::from(glyph_run.baseline() + metrics.descent) * layout_to_device + outset,
                    );
                    scene.push_layer(
                        Fill::NonZero,
                        Mix::Normal,
                        1.0,
                        shadow_transform,
                        &clip,
                        Some(Arc::new(filter)),
                        None,
                    );
                }
                // Positive font slant leans right at the top in paint's y-down coordinates.
                let glyph_xform = run
                    .synthesis()
                    .skew()
                    .map(|angle| Affine::skew(-angle.to_radians().tan() as f64, 0.0));
                let embolden = glyph_embolden(font_size, scale, run.synthesis().embolden());
                let stroke =
                    Stroke::new(styles.clone__webkit_text_stroke_width().to_f64_px() * scale);
                if stroke.width > 0.0 {
                    scene.draw_glyphs(
                        run.font(),
                        font_size,
                        should_hint_glyphs(embolden),
                        bytemuck::cast_slice(run.normalized_coords()),
                        embolden,
                        &stroke,
                        &anyrender::Paint::from(color),
                        1.0,
                        shadow_transform,
                        glyph_xform,
                        glyph_run.positioned_glyphs().map(|glyph| anyrender::Glyph {
                            id: glyph.id as _,
                            x: glyph.x * layout_to_device_f32,
                            y: glyph.y * layout_to_device_f32,
                        }),
                    );
                }
                scene.draw_glyphs(
                    run.font(),
                    font_size,
                    should_hint_glyphs(embolden),
                    bytemuck::cast_slice(run.normalized_coords()),
                    embolden,
                    Fill::NonZero,
                    &anyrender::Paint::from(color),
                    1.0,
                    shadow_transform,
                    glyph_xform,
                    glyph_run.positioned_glyphs().map(|glyph| anyrender::Glyph {
                        id: glyph.id as _,
                        x: glyph.x * layout_to_device_f32,
                        y: glyph.y * layout_to_device_f32,
                    }),
                );
                if sigma > 0.0 {
                    scene.pop_layer();
                }
            }
        }
    }
    let DrawTextContext {
        stack,
        path_scratch,
        deco_boxes,
        win_ascent_ratios,
    } = context;
    stack.clear();
    path_scratch.clear();
    deco_boxes.clear();

    // Persistent stack mirroring the ancestor path (inline root -> current run's
    // node) as we walk the runs. The `text-decoration-*` properties are *not*
    // inherited; instead a decoration set on an ancestor is propagated to the
    // descendant text it wraps. Rather than re-resolving styles for the whole
    // ancestor chain on every run, we cache each node's resolved values here and,
    // for each run, only resolve styles for the nodes newly descended into (popping
    // as we ascend). `path_scratch` is a reusable buffer for the run's node path.
    for line in lines {
        // Decorations accumulated for this line, keyed by decorating box, so each box is
        // painted once (spanning all its runs) using its own font — matching Firefox, which
        // draws one decoration per box rather than one stepped segment per differently-sized
        // run. Clearing preserves the allocation for the next line and inline context.
        deco_boxes.clear();

        for item in line.items() {
            if let PositionedLayoutItem::GlyphRun(glyph_run) = item {
                let run = glyph_run.run();
                let font = run.font();
                let font_size = run.font_size() * layout_to_device_f32;
                let metrics = run.font_metrics();
                let style = glyph_run.style();
                let synthesis = run.synthesis();
                let glyph_xform = synthesis
                    .skew()
                    .map(|angle| Affine::skew(-angle.to_radians().tan() as f64, 0.0));

                let css_font_size = font_size as f64 / scale;

                // Reconcile the stack with this run's ancestor path. Build the path
                // (inline root -> run node), keep the shared prefix already on the stack,
                // pop the rest, and resolve styles only for the newly-descended nodes.
                path_scratch.clear();
                let mut walk_id = Some(style.brush.id);
                while let Some(node_id) = walk_id {
                    path_scratch.push(node_id);
                    if node_id == inline_root_id {
                        break;
                    }
                    walk_id = doc.get_node(node_id).and_then(|node| node.parent);
                }
                path_scratch.reverse();

                let shared = stack
                    .iter()
                    .zip(path_scratch.iter())
                    .take_while(|(entry, node_id)| entry.node_id == **node_id)
                    .count();
                stack.truncate(shared);
                for &node_id in &path_scratch[shared..] {
                    stack.push(resolve_decoration_entry(doc, node_id));
                }

                // The glyph colour comes from the run's own node (the stack top): `color`
                // inherits, so the innermost inline element already carries the right value.
                let text_color = stack.last().map(|e| e.text_color).unwrap_or(Color::BLACK);

                let embolden = glyph_embolden(font_size, scale, synthesis.embolden());

                let normalized_coords: &[i16] = bytemuck::cast_slice(run.normalized_coords());
                let styles = doc
                    .get_node(style.brush.id)
                    .and_then(|node| node.primary_styles());
                let stroke_width = styles
                    .as_ref()
                    .map(|s| s.clone__webkit_text_stroke_width().to_f64_px() * scale)
                    .unwrap_or(0.0);
                let stroke_color = styles
                    .as_ref()
                    .map(|s| {
                        s.clone__webkit_text_stroke_color()
                            .resolve_to_absolute(&s.clone_color())
                            .as_color_color()
                    })
                    .unwrap_or(text_color);
                let order = styles.as_ref().map(|s| s.clone_paint_order());
                let stroke_first = order.is_some_and(|order| {
                    (0..3)
                        .find(|&i| {
                            matches!(order.order_at(i), PaintOrder::Fill | PaintOrder::Stroke)
                        })
                        .is_some_and(|i| order.order_at(i) == PaintOrder::Stroke)
                });
                let stroke = Stroke::new(stroke_width);
                for outline in [stroke_first, !stroke_first] {
                    if outline && stroke_width <= 0.0 {
                        continue;
                    }
                    let paint_style = if outline {
                        StyleRef::Stroke(&stroke)
                    } else {
                        StyleRef::Fill(Fill::NonZero)
                    };
                    scene.draw_glyphs(
                        font,
                        font_size,
                        should_hint_glyphs(embolden),
                        normalized_coords,
                        embolden,
                        paint_style,
                        &anyrender::Paint::from(if outline { stroke_color } else { text_color }),
                        1.0,
                        transform,
                        glyph_xform,
                        glyph_run.positioned_glyphs().map(|glyph| anyrender::Glyph {
                            id: glyph.id as _,
                            x: glyph.x * layout_to_device_f32,
                            y: glyph.y * layout_to_device_f32,
                        }),
                    );
                }

                // Accumulate this run's contribution to each decorating box on its ancestor
                // path. The decoration is drawn once per box after the whole line has been
                // walked (see `flush_line_decorations`), so mixed font sizes within a box
                // produce a single straight line rather than one stepped segment per run.
                let geometry = DecorationRunGeometry {
                    baseline: glyph_run.baseline() * layout_to_device_f32,
                    ascent: metrics.ascent * layout_to_device_f32,
                    descent: metrics.descent * layout_to_device_f32,
                    underline_offset: metrics.underline_offset * layout_to_device_f32,
                    underline_size: metrics.underline_size * layout_to_device_f32,
                    strikethrough_size: metrics.strikethrough_size * layout_to_device_f32,
                    font: font.clone(),
                    font_size,
                    css_font_size,
                };
                let run_node_id = style.brush.id;
                let run_x0 = glyph_run.offset() as f64 * layout_to_device;
                let run_x1 = run_x0 + glyph_run.advance() as f64 * layout_to_device;

                for entry in stack.iter() {
                    if entry.decoration.is_none() {
                        continue;
                    }
                    let idx = match deco_boxes.iter().position(|d| d.node_id == entry.node_id) {
                        Some(idx) => idx,
                        None => {
                            deco_boxes.push(LineDecoration {
                                node_id: entry.node_id,
                                deco: entry.decoration.clone().unwrap(),
                                min_x: f64::INFINITY,
                                max_x: f64::NEG_INFINITY,
                                own: None,
                                first: None,
                            });
                            deco_boxes.len() - 1
                        }
                    };
                    let acc = &mut deco_boxes[idx];
                    acc.min_x = acc.min_x.min(run_x0);
                    acc.max_x = acc.max_x.max(run_x1);
                    if acc.first.is_none() {
                        acc.first = Some(geometry.clone());
                    }
                    // A run whose innermost node is the box itself is the box's own text, so
                    // its font is the one Firefox positions and sizes the decoration with.
                    if entry.node_id == run_node_id {
                        acc.own = Some(geometry.clone());
                    }
                }
            }
        }

        flush_line_decorations(
            scene,
            transform,
            scale,
            deco_boxes,
            win_ascent_ratios,
            inline_root_id,
            line.metrics().baseline * layout_to_device_f32,
        );
    }
}

/// Draw selection highlight rectangles for the given byte range in a layout.
/// Uses Parley's Selection type for accurate geometry calculation.
pub(crate) fn draw_text_selection(
    scene: &mut impl PaintScene,
    layout: &Layout<TextBrush>,
    transform: Affine,
    selection_start: usize,
    selection_end: usize,
) {
    let anchor = Cursor::from_byte_index(layout, selection_start, Affinity::Downstream);
    let focus = Cursor::from_byte_index(layout, selection_end, Affinity::Downstream);
    let selection = Selection::new(anchor, focus);

    selection.geometry_with(layout, |rect, _line_idx| {
        let rect = kurbo::Rect::new(rect.x0, rect.y0, rect.x1, rect.y1);
        scene.fill(Fill::NonZero, transform, SELECTION_COLOR, None, &rect);
    });
}
