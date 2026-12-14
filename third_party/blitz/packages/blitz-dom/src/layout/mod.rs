//! Enable the dom to lay itself out using taffy
//!
//! In servo, style and layout happen together during traversal
//! However, in Blitz, we do a style pass then a layout pass.
//! This is slower, yes, but happens fast enough that it's not a huge issue.

use crate::node::{ComputedStyleRef, ImageData, NodeData, SpecialElementData};
use crate::{document::BaseDocument, dom_node_id, node::Node, taffy_node_id};
use markup5ever::{LocalName, local_name};
use std::cell::Ref;
use std::ops::{Deref, DerefMut};
use std::sync::Arc;
use style::Atom;
use style::values::computed::CSSPixelLength;
use style::values::computed::length_percentage::CalcLengthPercentage;
use stylo_taffy::TaffyStyloStyle;
use taffy::{
    AxisStaticEdge, AxisStaticPosition, BlockContext, CoreStyle as _, DetailedLayoutInfo,
    FlexDirection, LayoutContainingBlock, LayoutPartialTree, MaybeMath as _, MaybeResolve as _,
    NodeId, OofCandidate, ResolveOrZero, RoundTree, RunMode, TraversePartialTree, TraverseTree,
    compute_block_layout, compute_cached_layout, compute_flexbox_layout, compute_grid_layout,
    compute_leaf_layout, compute_oof_layout, prelude::*,
};

pub(crate) mod construct;
pub(crate) mod damage;
pub(crate) mod inline;
pub(crate) mod list;
pub(crate) mod paint_tree;
pub(crate) mod replaced;
pub(crate) mod table;
pub(crate) mod text_transform;
#[cfg(feature = "writing-mode")]
pub(crate) mod writing_mode;

use self::replaced::{
    IntrinsicSizes, ReplacedContext, compute_replaced_layout, is_replaced_element,
};
use self::table::TableTreeWrapper;

/// The default object size for replaced elements
/// (https://drafts.csswg.org/css-images/#default-object-size).
const DEFAULT_OBJECT_SIZE: taffy::Size<f32> = taffy::Size {
    width: 300.0,
    height: 150.0,
};

/// The intrinsic dimensions and default object size for a replaced element
/// whose intrinsic dimensions are determined by its tag: an image with no
/// loaded resource has no intrinsic dimensions and a zero default object size;
/// a canvas has an intrinsic size and aspect ratio given by its width/height
/// attributes (defaulting to 300x150); other replaced elements (video, iframe,
/// embed) have no intrinsic dimensions and the 300x150 default object size.
fn tag_intrinsic_sizes(
    tag_name: &LocalName,
    attr_size: taffy::Size<Option<f32>>,
) -> (IntrinsicSizes, taffy::Size<f32>) {
    if *tag_name == local_name!("img") || *tag_name == local_name!("svg") {
        return (IntrinsicSizes::default(), taffy::Size::ZERO);
    }
    if *tag_name == local_name!("canvas") {
        let width = attr_size.width.unwrap_or(300.0);
        let height = attr_size.height.unwrap_or(150.0);
        return (
            IntrinsicSizes {
                width: Some(width),
                height: Some(height),
                ratio: Some(width / height),
            },
            DEFAULT_OBJECT_SIZE,
        );
    }
    (IntrinsicSizes::default(), DEFAULT_OBJECT_SIZE)
}

pub(crate) fn resolve_calc_value(calc_ptr: *const (), parent_size: f32) -> f32 {
    let calc = unsafe { &*(calc_ptr as *const CalcLengthPercentage) };
    let result = calc.resolve(CSSPixelLength::new(parent_size));
    result.px()
}

/// Per-pass layout state: wraps the document for the duration of a layout pass and carries
/// the Taffy tree trait implementations. Derefs to [`BaseDocument`].
pub(crate) struct LayoutPassState<'doc> {
    doc: &'doc mut BaseDocument,
    /// Intrinsic sizing can lay out atomic inline descendants to obtain baselines.
    measuring: bool,
    /// The writing mode of the box whose layout algorithm is currently running (see
    /// `layout::writing_mode`). Child styles read during that algorithm are expressed in its axes.
    #[cfg(feature = "writing-mode")]
    pub(crate) layout_wm: stylo_taffy::WritingMode,
    /// The root element and the writing mode its algorithm runs in (see `BaseDocument::root_layout_wm`).
    #[cfg(feature = "writing-mode")]
    root_id: Option<crate::NodeId>,
    #[cfg(feature = "writing-mode")]
    root_wm: stylo_taffy::WritingMode,
    /// Whether the node whose layout algorithm is running aligns its children's `align-self` in its
    /// inline axis (a column flex container).
    #[cfg(feature = "writing-mode")]
    pub(crate) current_align_axis_is_inline: bool,
    /// The box currently being laid out in an orthogonal flow and its containing block's inline
    /// size, against which its percentage padding resolves (see `layout::writing_mode`).
    #[cfg(feature = "writing-mode")]
    pub(crate) orthogonal_percent_basis: Option<(crate::NodeId, f32)>,
}

impl<'doc> LayoutPassState<'doc> {
    /// The containing block's inline size when `dom_id` is the box currently laid out in an orthogonal
    /// flow: its percentage padding resolves against it (see `layout::writing_mode`).
    #[inline]
    fn orthogonal_percent_basis_of(&self, dom_id: crate::NodeId) -> Option<f32> {
        #[cfg(feature = "writing-mode")]
        {
            self.orthogonal_percent_basis
                .filter(|(node, _)| *node == dom_id)
                .map(|(_, basis)| basis)
        }
        #[cfg(not(feature = "writing-mode"))]
        {
            let _ = dom_id;
            None
        }
    }

    pub(crate) fn new(doc: &'doc mut BaseDocument) -> Self {
        #[cfg(feature = "writing-mode")]
        let root_id = doc.try_root_element().map(|root| root.id);
        Self {
            #[cfg(feature = "writing-mode")]
            root_wm: root_id.map_or(stylo_taffy::WritingMode::empty(), |id| {
                doc.root_layout_wm(id)
            }),
            doc,
            measuring: false,
            #[cfg(feature = "writing-mode")]
            root_id,
            #[cfg(feature = "writing-mode")]
            layout_wm: stylo_taffy::WritingMode::empty(),
            #[cfg(feature = "writing-mode")]
            current_align_axis_is_inline: false,
            #[cfg(feature = "writing-mode")]
            orthogonal_percent_basis: None,
        }
    }
}

impl Deref for LayoutPassState<'_> {
    type Target = BaseDocument;
    fn deref(&self) -> &BaseDocument {
        self.doc
    }
}

impl DerefMut for LayoutPassState<'_> {
    fn deref_mut(&mut self) -> &mut BaseDocument {
        self.doc
    }
}

impl LayoutPassState<'_> {
    fn node_from_id(&self, node_id: taffy::prelude::NodeId) -> &Node {
        &self.nodes[dom_node_id(node_id)]
    }
    fn node_from_id_mut(&mut self, node_id: taffy::prelude::NodeId) -> &mut Node {
        &mut self.nodes[dom_node_id(node_id)]
    }
}

impl LayoutPassState<'_> {
    /// Run the node's layout algorithm, then lay out the out-of-flow (absolute/fixed)
    /// boxes for which it is the containing block. Must be called inside the layout
    /// cache wrapper so that cache hits do not re-run the out-of-flow pass.
    fn compute_child_layout_internal(
        &mut self,
        node_id: NodeId,
        inputs: taffy::tree::LayoutInput,
        block_ctx: Option<&mut BlockContext<'_>>,
    ) -> taffy::tree::LayoutOutput {
        #[cfg(feature = "writing-mode")]
        {
            self.compute_child_layout_in_own_wm(node_id, inputs, block_ctx)
        }
        #[cfg(not(feature = "writing-mode"))]
        {
            self.compute_child_layout_in_current_wm(node_id, inputs, block_ctx)
        }
    }

    /// Retained geometry and the final cache entry describe the same layout.
    /// A size probe can replace that geometry, so ancestors can no longer skip
    /// visiting the affected subtree. Their intrinsic size entries remain valid.
    fn invalidate_retained_layout(&mut self, node_id: crate::NodeId) {
        let mut current = Some(node_id);
        while let Some(node) = current.and_then(|id| self.nodes.get_mut(id)) {
            if let Some(data) = node.try_layout_data_mut() {
                data.retained_layout_invalidated = true;
            }
            current = node.layout_parent.get();
        }
    }

    /// Lay out `node_id` in the writing mode of the currently running algorithm (its parent's)
    pub(crate) fn compute_child_layout_in_current_wm(
        &mut self,
        node_id: NodeId,
        inputs: taffy::tree::LayoutInput,
        block_ctx: Option<&mut BlockContext<'_>>,
    ) -> taffy::tree::LayoutOutput {
        let measuring = self.measuring;
        let can_cache_perform =
            !measuring && inputs.run_mode == RunMode::PerformLayout && (block_ctx.is_none() || !cfg!(feature = "floats"));
        if measuring && inputs.run_mode == RunMode::PerformLayout {
            self.invalidate_retained_layout(dom_node_id(node_id));
        }
        self.measuring |= inputs.run_mode == RunMode::ComputeSize;
        let mut output = self.dispatch_child_layout(node_id, inputs, block_ctx);
        if inputs.run_mode == RunMode::PerformLayout {
            compute_oof_layout(self, node_id, &mut output);
            if can_cache_perform {
                self.nodes[dom_node_id(node_id)].last_perform_layout =
                    Some((inputs, output.clone()));
            } else if !measuring {
                self.nodes[dom_node_id(node_id)].last_perform_layout = None;
            }
        }
        self.measuring = measuring;
        output
    }

    /// The style of a node being laid out *by* the node whose algorithm is currently running,
    /// expressed in that node's writing mode (see `layout::writing_mode`).
    #[inline]
    pub(crate) fn child_layout_style<'a>(
        &self,
        node: &'a Node,
    ) -> stylo_taffy::TaffyStyloStyle<ComputedStyleRef<'a>> {
        #[cfg(feature = "writing-mode")]
        {
            let mut style = node.layout_style_in(self.layout_wm);
            style.align_axis_is_inline = self.current_align_axis_is_inline;
            style
        }
        #[cfg(not(feature = "writing-mode"))]
        {
            node.layout_style()
        }
    }

    fn dispatch_child_layout(
        &mut self,
        node_id: NodeId,
        inputs: taffy::tree::LayoutInput,
        block_ctx: Option<&mut BlockContext<'_>>,
    ) -> taffy::tree::LayoutOutput {
        let orthogonal_percent_basis = self.orthogonal_percent_basis_of(dom_node_id(node_id));
        let doc = &mut *self.doc;
        let node = &mut doc.nodes[dom_node_id(node_id)];

        let font_styles = node.primary_styles().map(|style| style.clone());
        let font_size = font_styles
            .as_ref()
            .map(|style| style.clone_font_size().used_size().px());
        let metrics_provider = crate::font_metrics::BlitzFontMetricsProvider {
            font_ctx: doc.font_ctx.clone(),
        };
        let mut column_advance = None;
        let mut measure_columns = |columns: u32| {
            let advance = *column_advance.get_or_insert_with(|| {
                font_styles
                    .as_ref()
                    .map(|style| {
                        metrics_provider.control_character_width(
                            style.get_font(),
                            style.clone_font_size().used_size(),
                        )
                    })
                    .unwrap_or(font_size.unwrap_or(16.0) * 0.5)
            });
            (advance * columns as f32).ceil()
        };
        let mut line_metrics = None;
        let mut measure_line = || {
            *line_metrics.get_or_insert_with(|| {
                let Some(style) = font_styles.as_ref() else {
                    return (16.0, 16.0);
                };
                // An empty line measures the styled font and explicit line-height without
                // letting the current value's fallback glyphs resize or shift the control.
                let text_style = crate::stylo_to_parley::style(dom_node_id(node_id), style);
                let scale = doc.viewport.scale();
                let mut fonts = doc.font_ctx.lock().unwrap();
                let builder = doc
                    .layout_ctx
                    .tree_builder(&mut fonts, scale, true, &text_style);
                let mut strut = builder.build().0;
                strut.break_all_lines(None);
                (
                    strut.height() / scale,
                    strut
                        .lines()
                        .next()
                        .map_or(0.0, |line| line.metrics().baseline / scale),
                )
            })
        };

        let mut inputs = inputs;
        if matches!(
            node.element_data()
                .map(|element| element.name.local.as_ref()),
            Some("input" | "textarea" | "select")
        ) && inputs.available_space.width == AvailableSpace::MinContent
            && inputs.known_dimensions.width.is_none()
        {
            let style = node.layout_style();
            let width = style.size().width;
            // Cyclic percentages on replaced form controls contribute against
            // zero. Flex's ContentSize mode otherwise discards the percentage
            // before reaching the leaf, incorrectly retaining cols/size widths.
            if width.maybe_resolve(None, resolve_calc_value).is_none() {
                let padding_border = style
                    .padding()
                    .resolve_or_zero(inputs.parent_size.width, resolve_calc_value)
                    + style
                        .border()
                        .resolve_or_zero(inputs.parent_size.width, resolve_calc_value);
                let adjustment = if style.box_sizing() == taffy::BoxSizing::ContentBox {
                    padding_border.horizontal_axis_sum()
                } else {
                    0.0
                };
                inputs.known_dimensions.width = width
                    .maybe_resolve(Some(0.0), resolve_calc_value)
                    .map(|width| width + adjustment);
            }
        }

        let appearance_none = node
            .primary_styles()
            .is_some_and(|s| s.clone_appearance() == style::values::specified::Appearance::None);

        match &mut node.data {
            NodeData::Text(data) => {
                // With the new "inline context" architecture all text nodes should be wrapped in an "inline layout context"
                // and should therefore never be measured individually.
                #[cfg(feature = "tracing")]
                tracing::error!(
                    node_id = ?dom_node_id(node_id),
                    data = ?data,
                    "Tried to lay out text node individually",
                );

                #[cfg(not(feature = "tracing"))]
                let _ = data;

                taffy::LayoutOutput::HIDDEN
                // unreachable!();

                // compute_leaf_layout(inputs, &node.style, |known_dimensions, available_space| {
                //     let context = TextContext {
                //         text_content: &data.content.trim(),
                //         writing_mode: WritingMode::Horizontal,
                //     };
                //     let font_metrics = FontMetrics {
                //         char_width: 8.0,
                //         char_height: 16.0,
                //     };
                //     text_measure_function(
                //         known_dimensions,
                //         available_space,
                //         &context,
                //         &font_metrics,
                //     )
                // })
            }
            NodeData::Element(element_data) | NodeData::AnonymousBlock(element_data) => {
                // TODO: deduplicate with single-line text input
                if *element_data.name.local == *"textarea" {
                    let dimension = |name, default| {
                        element_data
                            .attr(name)
                            .and_then(|value| {
                                style::servo::attr::parse_unsigned_integer(value.chars()).ok()
                            })
                            .filter(|value| *value > 0)
                            .unwrap_or(default)
                    };
                    let rows = dimension(local_name!("rows"), 2);
                    let cols = dimension(local_name!("cols"), 20);

                    let output = compute_leaf_layout(
                        inputs,
                        &node.layout_style(),
                        resolve_calc_value,
                        |_known_size, _available_space| taffy::Size {
                            // HTML cols describes visible characters, with room for the
                            // native vertical scrollbar even before content overflows.
                            width: measure_columns(cols) + 15.0,
                            height: measure_line().0 * rows as f32,
                        },
                    );
                    if inputs.run_mode == RunMode::PerformLayout {
                        let pb = {
                            let style = node.layout_style();
                            style
                                .padding()
                                .resolve_or_zero(inputs.parent_size.width, resolve_calc_value)
                                + style
                                    .border()
                                    .resolve_or_zero(inputs.parent_size.width, resolve_calc_value)
                        };
                        let content_width = (output.size.width - pb.horizontal_axis_sum()).max(0.0);
                        let doc = &mut *self.doc;
                        let scale = doc.viewport.scale();
                        let node = &mut doc.nodes[dom_node_id(node_id)];
                        if let Some(input) = node
                            .data
                            .downcast_element_mut()
                            .and_then(|el| el.text_input_data_mut())
                        {
                            input.editor.set_width(Some(content_width * scale));
                            input.editor.refresh_layout(
                                &mut doc.font_ctx.lock().unwrap(),
                                &mut doc.layout_ctx,
                            );
                        }
                    }
                    return output;
                }

                if let Some(select) = element_data.select_data() {
                    let size = taffy::Size {
                        width: select.intrinsic_width as f32,
                        height: (select.line_height + 2.0) as f32,
                    };
                    let mut output = compute_leaf_layout(
                        inputs,
                        &node.layout_style(),
                        resolve_calc_value,
                        |_known_size, _available_space| size,
                    );
                    let (line_height, baseline) = measure_line();
                    let baseline = (output.size.height - line_height) / 2.0 + baseline;
                    output.baselines = taffy::Baselines {
                        first: Some(baseline),
                        last: Some(baseline),
                    };
                    return output;
                }
                if *element_data.name.local == *"input" {
                    match element_data.attr(local_name!("type")) {
                        // if the input type is hidden, hide it
                        Some("hidden") => {
                            return taffy::LayoutOutput::HIDDEN;
                        }
                        Some("range") => {
                            let mut output = compute_leaf_layout(
                                inputs,
                                &node.layout_style(),
                                resolve_calc_value,
                                |_known_size, _available_space| taffy::Size {
                                    width: 129.0,
                                    height: 16.0,
                                },
                            );
                            output.baselines = taffy::Baselines {
                                first: Some(output.size.height),
                                last: Some(output.size.height),
                            };
                            return output;
                        }
                        Some("checkbox" | "radio") if !appearance_none => {
                            let mut output = compute_leaf_layout(
                                inputs,
                                &node.layout_style(),
                                resolve_calc_value,
                                // CSS auto dimensions use the native control's
                                // intrinsic size; authored dimensions are resolved
                                // independently by the leaf layout owner.
                                |_known_size, _available_space| taffy::Size {
                                    width: 13.0,
                                    height: 13.0,
                                },
                            );
                            output.baselines = taffy::Baselines {
                                first: Some(output.size.height),
                                last: Some(output.size.height),
                            };
                            return output;
                        }
                        _ if element_data.text_input_is_multiline() == Some(false) => {
                            let columns = element_data
                                .attr(local_name!("size"))
                                .filter(|_| {
                                    element_data.attr(local_name!("type")) != Some("number")
                                })
                                .and_then(|value| {
                                    style::servo::attr::parse_unsigned_integer(value.chars()).ok()
                                })
                                .filter(|value| *value > 0)
                                .unwrap_or(20);
                            let mut output = compute_leaf_layout(
                                inputs,
                                &node.layout_style(),
                                resolve_calc_value,
                                |_known_size, available_space| taffy::Size {
                                    width: match available_space.width {
                                        AvailableSpace::Definite(limit) => {
                                            limit.min(measure_columns(columns))
                                        }
                                        AvailableSpace::MinContent | AvailableSpace::MaxContent => {
                                            measure_columns(columns)
                                        }
                                    },
                                    height: measure_line().0,
                                },
                            );
                            let (line_height, baseline) = measure_line();
                            let baseline = (output.size.height - line_height) / 2.0 + baseline;
                            output.baselines = taffy::Baselines {
                                first: Some(baseline),
                                last: Some(baseline),
                            };
                            return output;
                        }
                        _ => {}
                    }
                }

                if is_replaced_element(&element_data.name.local)
                    || element_data.content_image.is_some()
                {
                    // Width/height attributes are presentational hints mapped to the CSS
                    // width/height properties by
                    // `synthesize_presentational_hints_for_legacy_attributes`, so they
                    // are already part of the style. They are only read here for the
                    // elements whose attributes determine their *intrinsic* size
                    // (canvas, and custom widgets on canvas tags).
                    let attr_size = taffy::Size {
                        width: element_data
                            .attr(local_name!("width"))
                            .and_then(|val| val.parse::<f32>().ok()),
                        height: element_data
                            .attr(local_name!("height"))
                            .and_then(|val| val.parse::<f32>().ok()),
                    };

                    let image_intrinsic_sizes = |image_data: &ImageData| match image_data {
                        ImageData::Raster(image) => {
                            let (width, height) = (image.width as f32, image.height as f32);
                            (
                                IntrinsicSizes {
                                    width: Some(width),
                                    height: Some(height),
                                    ratio: Some(width / height),
                                },
                                DEFAULT_OBJECT_SIZE,
                            )
                        }
                        #[cfg(feature = "svg")]
                        ImageData::Svg(svg) => {
                            let mut width = svg.intrinsic_width();
                            let mut height = svg.intrinsic_height();
                            // An SVG with no declared dimensions and no viewBox has no
                            // intrinsic dimensions per CSS, but usvg still resolves a
                            // concrete size; use it in place of the default object size.
                            if width.is_none()
                                && height.is_none()
                                && svg.viewbox_aspect_ratio().is_none()
                            {
                                let size = svg.tree.size();
                                width = Some(size.width());
                                height = Some(size.height());
                            }
                            (
                                IntrinsicSizes {
                                    width,
                                    height,
                                    ratio: Some(svg.aspect_ratio()),
                                },
                                DEFAULT_OBJECT_SIZE,
                            )
                        }
                        ImageData::None => (IntrinsicSizes::default(), taffy::Size::ZERO),
                    };

                    // Get the element's intrinsic dimensions and default object size
                    let (intrinsic_sizes, default_object_size) = if let Some(content_image) =
                        &element_data.content_image
                    {
                        if content_image.status == crate::node::Status::Ok {
                            image_intrinsic_sizes(&content_image.image)
                        } else {
                            (IntrinsicSizes::default(), taffy::Size::ZERO)
                        }
                    } else {
                        match &element_data.special_data {
                            SpecialElementData::Image(image_data) => {
                                image_intrinsic_sizes(image_data)
                            }
                            SpecialElementData::Canvas(_)
                            | SpecialElementData::SubDocument(_)
                            | SpecialElementData::None => {
                                tag_intrinsic_sizes(&element_data.name.local, attr_size)
                            }
                            #[cfg(feature = "custom-widget")]
                            SpecialElementData::CustomWidget(widget_data) => {
                                let (fallback, default_object_size) =
                                    tag_intrinsic_sizes(&element_data.name.local, attr_size);
                                // A canvas's content attributes determine its intrinsic size,
                                // overriding the widget-reported one; the widget-reported size
                                // in turn overrides the tag's fallback.
                                let attr_intrinsic =
                                    if *element_data.name.local == local_name!("canvas") {
                                        attr_size
                                    } else {
                                        taffy::Size::NONE
                                    };
                                let attr_ratio = match (attr_intrinsic.width, attr_intrinsic.height)
                                {
                                    (Some(w), Some(h)) => Some(w / h),
                                    _ => None,
                                };
                                let widget_sizes = widget_data.widget.intrinsic_sizes();
                                (
                                    IntrinsicSizes {
                                        width: attr_intrinsic
                                            .width
                                            .or(widget_sizes.width)
                                            .or(fallback.width),
                                        height: attr_intrinsic
                                            .height
                                            .or(widget_sizes.height)
                                            .or(fallback.height),
                                        ratio: attr_ratio
                                            .or(widget_sizes.ratio)
                                            .or(fallback.ratio),
                                    },
                                    default_object_size,
                                )
                            }
                            _ => unreachable!(),
                        }
                    };

                    #[cfg(feature = "writing-mode")]
                    let (intrinsic_sizes, default_object_size) =
                        if node.writing_mode().is_vertical() {
                            // Intrinsic sizes are physical; the element's algorithm runs in its own writing mode
                            (
                                crate::layout::replaced::IntrinsicSizes {
                                    width: intrinsic_sizes.height,
                                    height: intrinsic_sizes.width,
                                    ratio: intrinsic_sizes.ratio.map(|ratio| 1.0 / ratio),
                                },
                                default_object_size.transpose(),
                            )
                        } else {
                            (intrinsic_sizes, default_object_size)
                        };

                    let replaced_context = ReplacedContext {
                        intrinsic_sizes,
                        default_object_size,
                    };

                    let mut style = node.layout_style();
                    style.set_percent_basis(orthogonal_percent_basis);
                    return compute_replaced_layout(
                        inputs,
                        &style,
                        resolve_calc_value,
                        &replaced_context,
                    );
                }

                if node.flags.is_table_root() {
                    // The space available to an absolutely positioned table never exceeds
                    // the size of its containing block (less the table's margins), even
                    // when negative insets would otherwise add to it
                    // (https://drafts.csswg.org/css-tables-3/#abspos).
                    let mut inputs = inputs;
                    if self.nodes[dom_node_id(node_id)].is_out_of_flow() {
                        let margin = self.nodes[dom_node_id(node_id)]
                            .layout_style()
                            .margin()
                            .resolve_or_zero(inputs.parent_size.width, resolve_calc_value);
                        let max_available_space = inputs
                            .parent_size
                            .maybe_sub(margin.sum_axes())
                            .maybe_max(taffy::Size::ZERO);
                        inputs.available_space =
                            inputs.available_space.maybe_min(max_available_space);
                    }

                    let SpecialElementData::TableRoot(context) = &self.nodes[dom_node_id(node_id)]
                        .data
                        .downcast_element()
                        .unwrap()
                        .special_data
                    else {
                        panic!("Node marked as table root but doesn't have TableContext");
                    };
                    let context = Arc::clone(context);

                    let mut table_wrapper = TableTreeWrapper {
                        doc: self,
                        ctx: context,
                    };
                    let mut output = compute_grid_layout(&mut table_wrapper, node_id, inputs);

                    // Absolutely positioned children take no part in the table grid. Their
                    // static position is the top-left of the table's content box.
                    let context = table_wrapper.ctx;
                    if inputs.run_mode == RunMode::PerformLayout && !context.oof_children.is_empty()
                    {
                        let style = &context.style;
                        let parent_width = inputs.parent_size.width;
                        let padding = style
                            .padding
                            .resolve_or_zero(parent_width, resolve_calc_value);
                        let border = style
                            .border
                            .resolve_or_zero(parent_width, resolve_calc_value);
                        let static_position = taffy::Point {
                            x: padding.left + border.left,
                            y: padding.top + border.top,
                        }
                        .map(|pos| AxisStaticPosition::from_edge(pos, AxisStaticEdge::Start));
                        let in_flow_count = context.cells.len();
                        for (idx, (child_id, position)) in context.oof_children.iter().enumerate() {
                            output.oof_candidates.push(OofCandidate {
                                node: taffy_node_id(*child_id),
                                order: (in_flow_count + idx) as u32,
                                position: *position,
                                static_position,
                            });
                        }
                    }

                    // HACK: Cap scrollable overflow at node size to prevent scrolling
                    output.scrollable_overflow_rect.left = 0.0;
                    output.scrollable_overflow_rect.top = 0.0;
                    output.scrollable_overflow_rect.right =
                        output.scrollable_overflow_rect.right.min(output.size.width);
                    output.scrollable_overflow_rect.bottom = output
                        .scrollable_overflow_rect
                        .bottom
                        .min(output.size.height);

                    return output;
                }

                if node.flags.is_inline_root() {
                    return self.compute_inline_layout(dom_node_id(node_id), inputs, block_ctx);
                }

                // The default CSS file will set
                match node.taffy_display() {
                    Display::Block => compute_block_layout(self, node_id, inputs, block_ctx),
                    Display::FlowRoot => compute_block_layout(self, node_id, inputs, None),
                    Display::Flex => {
                        #[cfg(feature = "writing-mode")]
                        {
                            self.current_align_axis_is_inline = node.is_column_flex_container();
                        }
                        compute_flexbox_layout(self, node_id, inputs)
                    }
                    Display::Grid => compute_grid_layout(self, node_id, inputs),
                    Display::None => taffy::LayoutOutput::HIDDEN,
                }
            }
            NodeData::Document(_) | NodeData::DocumentFragment(_) => {
                compute_block_layout(self, node_id, inputs, None)
            }

            _ => taffy::LayoutOutput::HIDDEN,
        }
    }
}

impl TraversePartialTree for LayoutPassState<'_> {
    type ChildIter<'a>
        = RefCellChildIter<'a>
    where
        Self: 'a;

    fn child_ids(&self, node_id: NodeId) -> Self::ChildIter<'_> {
        let layout_children = self.node_from_id(node_id).layout_children.borrow(); //.unwrap().as_ref();
        RefCellChildIter::new(Ref::map(layout_children, |children| {
            children.as_ref().map(|c| c.as_slice()).unwrap_or(&[])
        }))
    }

    fn child_count(&self, node_id: NodeId) -> usize {
        self.node_from_id(node_id)
            .layout_children
            .borrow()
            .as_ref()
            .map(|c| c.len())
            .unwrap_or(0)
    }

    fn get_child_id(&self, node_id: NodeId, index: usize) -> NodeId {
        taffy_node_id(
            self.node_from_id(node_id)
                .layout_children
                .borrow()
                .as_ref()
                .unwrap()[index],
        )
    }
}
impl TraverseTree for LayoutPassState<'_> {}

impl LayoutPartialTree for LayoutPassState<'_> {
    type CoreContainerStyle<'a>
        = TaffyStyloStyle<ComputedStyleRef<'a>>
    where
        Self: 'a;

    type CustomIdent = Atom;

    fn get_core_container_style(&self, node_id: NodeId) -> Self::CoreContainerStyle<'_> {
        #[cfg(feature = "writing-mode")]
        {
            // Container styles are read by the node's own algorithm (or, for the containing block
            // of an out-of-flow box, by that box's algorithm) and are expressed in the node's writing mode.
            let dom_id = dom_node_id(node_id);
            let mut style = self.nodes[dom_id].layout_style_in(self.layout_wm_of(dom_id));
            style.set_percent_basis(self.orthogonal_percent_basis_of(dom_id));
            style
        }
        #[cfg(not(feature = "writing-mode"))]
        {
            self.node_from_id(node_id).layout_style()
        }
    }

    fn set_unrounded_layout(&mut self, node_id: NodeId, layout: &Layout) {
        *self.node_from_id_mut(node_id).unrounded_layout_mut() = *layout;
    }

    fn resolve_calc_value(&self, calc_ptr: *const (), parent_size: f32) -> f32 {
        resolve_calc_value(calc_ptr, parent_size)
    }

    #[inline(always)]
    fn compute_child_layout(
        &mut self,
        node_id: NodeId,
        inputs: taffy::LayoutInput,
    ) -> taffy::LayoutOutput {
        compute_cached_layout(self, node_id, inputs, |tree, node_id, inputs| {
            tree.compute_child_layout_internal(node_id, inputs, None)
        })
    }
}

impl LayoutContainingBlock for LayoutPassState<'_> {
    type OofItemStyle<'a>
        = TaffyStyloStyle<ComputedStyleRef<'a>>
    where
        Self: 'a;

    fn get_oof_item_style(&self, node_id: NodeId) -> Self::OofItemStyle<'_> {
        self.child_layout_style(self.node_from_id(node_id))
    }

    fn clear_hoisted_children(&mut self, node_id: NodeId) {
        let containing_block = dom_node_id(node_id);
        let mut hoisted = self.node_from_id(node_id).hoisted_children.borrow_mut();
        for &hoisted_id in hoisted.iter() {
            // A box which has since been claimed by another containing block
            // must keep pointing at that one.
            if let Some(node) = self.nodes.get(hoisted_id) {
                if node.oof_containing_block.get() == Some(containing_block) {
                    node.oof_containing_block.set(None);
                }
            }
        }
        hoisted.clear();
    }

    fn add_hoisted_children(&mut self, node_id: NodeId, hoisted: &[NodeId]) {
        let containing_block = dom_node_id(node_id);
        let node = self.node_from_id(node_id);
        node.hoisted_children
            .borrow_mut()
            .extend(hoisted.iter().copied().map(dom_node_id));
        for &hoisted_id in hoisted {
            self.node_from_id(hoisted_id)
                .oof_containing_block
                .set(Some(containing_block));
        }
    }

    fn get_detailed_layout_info(&self, node_id: NodeId) -> &DetailedLayoutInfo<Atom> {
        self.node_from_id(node_id)
            .element_data()
            .map(|element| &element.detailed_layout_info)
            .unwrap_or(&DetailedLayoutInfo::None)
    }
}

impl taffy::CacheTree for LayoutPassState<'_> {
    #[inline]
    fn cache_get(
        &mut self,
        node_id: NodeId,
        inputs: &taffy::LayoutInput,
    ) -> Option<taffy::LayoutOutput> {
        let data = self.node_from_id_mut(node_id).try_layout_data_mut()?;
        if inputs.run_mode == RunMode::PerformLayout && data.retained_layout_invalidated {
            return None;
        }
        data.cache.get(inputs)
    }

    #[inline]
    fn cache_store(
        &mut self,
        node_id: NodeId,
        inputs: &taffy::LayoutInput,
        layout_output: taffy::LayoutOutput,
    ) {
        let data = self.node_from_id_mut(node_id).layout_data_mut();
        data.cache.store(inputs, layout_output);
        if inputs.run_mode == RunMode::PerformLayout {
            data.retained_layout_invalidated = false;
        }
    }

    #[inline]
    fn cache_clear(&mut self, node_id: NodeId) {
        self.node_from_id_mut(node_id).clear_layout_cache();
    }
}

impl taffy::LayoutBlockContainer for LayoutPassState<'_> {
    type BlockContainerStyle<'a>
        = TaffyStyloStyle<ComputedStyleRef<'a>>
    where
        Self: 'a;

    type BlockItemStyle<'a>
        = TaffyStyloStyle<ComputedStyleRef<'a>>
    where
        Self: 'a;

    fn get_block_container_style(&self, node_id: NodeId) -> Self::BlockContainerStyle<'_> {
        self.get_core_container_style(node_id)
    }

    fn get_block_child_style(&self, child_node_id: NodeId) -> Self::BlockItemStyle<'_> {
        self.child_layout_style(self.node_from_id(child_node_id))
    }

    #[inline(always)]
    fn compute_block_child_layout(
        &mut self,
        node_id: NodeId,
        inputs: taffy::LayoutInput,
        block_ctx: Option<&mut BlockContext<'_>>,
    ) -> taffy::LayoutOutput {
        compute_cached_layout(self, node_id, inputs, |tree, node_id, inputs| {
            tree.compute_child_layout_internal(node_id, inputs, block_ctx)
        })
    }
}

impl taffy::LayoutFlexboxContainer for LayoutPassState<'_> {
    type FlexboxContainerStyle<'a>
        = TaffyStyloStyle<ComputedStyleRef<'a>>
    where
        Self: 'a;

    type FlexboxItemStyle<'a>
        = TaffyStyloStyle<ComputedStyleRef<'a>>
    where
        Self: 'a;

    fn get_flexbox_container_style(&self, node_id: NodeId) -> Self::FlexboxContainerStyle<'_> {
        self.get_core_container_style(node_id)
    }

    fn get_flexbox_child_style(&self, child_node_id: NodeId) -> Self::FlexboxItemStyle<'_> {
        self.child_layout_style(self.node_from_id(child_node_id))
    }
}

impl taffy::LayoutGridContainer for LayoutPassState<'_> {
    type GridContainerStyle<'a>
        = TaffyStyloStyle<ComputedStyleRef<'a>>
    where
        Self: 'a;

    type GridItemStyle<'a>
        = TaffyStyloStyle<ComputedStyleRef<'a>>
    where
        Self: 'a;

    fn get_grid_container_style(&self, node_id: NodeId) -> Self::GridContainerStyle<'_> {
        self.get_core_container_style(node_id)
    }

    fn get_grid_child_style(&self, child_node_id: NodeId) -> Self::GridItemStyle<'_> {
        self.child_layout_style(self.node_from_id(child_node_id))
    }

    fn set_detailed_grid_info(
        &mut self,
        node_id: NodeId,
        detailed_grid_info: taffy::DetailedGridInfo<Atom>,
    ) {
        let node = self.node_from_id_mut(node_id);
        if let Some(element) = node.element_data_mut() {
            element.detailed_layout_info = DetailedLayoutInfo::Grid(Box::new(detailed_grid_info));
        }
    }
}

impl RoundTree for LayoutPassState<'_> {
    fn get_unrounded_layout(&self, node_id: NodeId) -> Layout {
        *self.node_from_id(node_id).unrounded_layout()
    }

    fn set_final_layout(&mut self, node_id: NodeId, layout: &Layout) {
        let node = self.node_from_id_mut(node_id);
        // Taffy snaps border insets to whole CSS pixels. Preserve the unrounded
        // thickness as in the physical writing-mode traversal.
        #[cfg(not(feature = "writing-mode"))]
        let layout = &Layout {
            border: node.unrounded_layout().border,
            ..*layout
        };
        node.base_scroll_overflow = layout.scrollable_overflow_rect;
        *node.final_layout_mut() = *layout;
    }

    fn is_out_of_flow(&self, node_id: NodeId) -> bool {
        self.node_from_id(node_id).is_out_of_flow()
    }

    fn hoisted_child_count(&self, node_id: NodeId) -> usize {
        self.node_from_id(node_id).hoisted_children.borrow().len()
    }

    fn get_hoisted_child_id(&self, node_id: NodeId, index: usize) -> NodeId {
        taffy_node_id(self.node_from_id(node_id).hoisted_children.borrow()[index])
    }
}

pub(crate) struct TaffyDebugTree<'doc>(pub(crate) &'doc BaseDocument);

impl TaffyDebugTree<'_> {
    fn node_from_id(&self, node_id: NodeId) -> &Node {
        &self.0.nodes[dom_node_id(node_id)]
    }
}

impl TraversePartialTree for TaffyDebugTree<'_> {
    type ChildIter<'a>
        = RefCellChildIter<'a>
    where
        Self: 'a;

    fn child_ids(&self, node_id: NodeId) -> Self::ChildIter<'_> {
        let layout_children = self.node_from_id(node_id).layout_children.borrow();
        RefCellChildIter::new(Ref::map(layout_children, |children| {
            children.as_ref().map(|c| c.as_slice()).unwrap_or(&[])
        }))
    }

    fn child_count(&self, node_id: NodeId) -> usize {
        self.node_from_id(node_id)
            .layout_children
            .borrow()
            .as_ref()
            .map(|c| c.len())
            .unwrap_or(0)
    }

    fn get_child_id(&self, node_id: NodeId, index: usize) -> NodeId {
        taffy_node_id(
            self.node_from_id(node_id)
                .layout_children
                .borrow()
                .as_ref()
                .unwrap()[index],
        )
    }
}

impl TraverseTree for TaffyDebugTree<'_> {}

impl PrintTree for TaffyDebugTree<'_> {
    fn get_debug_label(&self, node_id: NodeId) -> &'static str {
        let node = &self.node_from_id(node_id);

        match node.data {
            NodeData::Document(_) | NodeData::DocumentFragment(_) => "DOCUMENT",
            // NodeData::Doctype { .. } => return "DOCTYPE",
            NodeData::Text { .. } => node.node_debug_str().leak(),
            NodeData::Comment { .. } => "COMMENT",
            NodeData::AnonymousBlock(_) => "ANONYMOUS BLOCK",
            NodeData::Element(_) => {
                let style = node.layout_style();
                let display = match node.taffy_display() {
                    Display::Flex => match taffy::FlexboxContainerStyle::flex_direction(&style) {
                        FlexDirection::Row | FlexDirection::RowReverse => "FLEX ROW",
                        FlexDirection::Column | FlexDirection::ColumnReverse => "FLEX COL",
                    },
                    Display::Grid => "GRID",
                    Display::Block => "BLOCK",
                    Display::FlowRoot => "FLOW ROOT",
                    Display::None => "NONE",
                };
                format!("{} ({})", node.node_debug_str(), display).leak()
            } // NodeData::ProcessingInstruction { .. } => return "PROCESSING INSTRUCTION",
        }
    }

    fn get_final_layout(&self, node_id: NodeId) -> Layout {
        *self.node_from_id(node_id).final_layout()
    }
}

// pub struct ChildIter<'a>(std::slice::Iter<'a, usize>);
// impl<'a> Iterator for ChildIter<'a> {
//     type Item = NodeId;
//     fn next(&mut self) -> Option<Self::Item> {
//         self.0.next().copied().map(NodeId::from)
//     }
// }

pub struct RefCellChildIter<'a> {
    items: Ref<'a, [crate::NodeId]>,
    idx: usize,
}
impl<'a> RefCellChildIter<'a> {
    fn new(items: Ref<'a, [crate::NodeId]>) -> RefCellChildIter<'a> {
        RefCellChildIter { items, idx: 0 }
    }
}

impl Iterator for RefCellChildIter<'_> {
    type Item = NodeId;
    fn next(&mut self) -> Option<Self::Item> {
        self.items.get(self.idx).map(|id| {
            self.idx += 1;
            taffy_node_id(*id)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Attribute, DocumentConfig, qual_name};
    use blitz_traits::shell::{ColorScheme, Viewport};
    use taffy::{LayoutBlockContainer, LayoutInput, RequestedAxis};

    #[test]
    fn intrinsic_text_measurement_preserves_cached_layout_geometry() {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(400, 300, 1.0, ColorScheme::Light)),
            font_ctx: Some(crate::build_single_font_ctx(include_bytes!(
                "../../tests/fonts/dejavu-sans-ascii.ttf"
            ))),
            ..Default::default()
        });
        let document = doc.root_node().id;
        let mut dom = doc.mutate();
        let html = dom.create_element(qual_name!("html", html), vec![]);
        let body = dom.create_element(qual_name!("body", html), vec![]);
        let paragraph = dom.create_element(
            qual_name!("p", html),
            vec![Attribute {
                name: qual_name!("style"),
                value: "font: 16px 'DejaVu Sans'".into(),
            }],
        );
        let text = dom.create_text_node("One two three four five six");
        dom.append_children(paragraph, &[text]);
        dom.append_children(body, &[paragraph]);
        dom.append_children(html, &[body]);
        dom.append_children(document, &[html]);
        drop(dom);
        doc.resolve(0.0);

        let line_count = |tree: &LayoutPassState<'_>| {
            tree.nodes[paragraph]
                .element_data()
                .unwrap()
                .inline_layout_data
                .as_ref()
                .unwrap()
                .layout
                .len()
        };
        let mut tree = LayoutPassState::new(&mut doc);
        let available_space = Size {
            width: AvailableSpace::Definite(400.0),
            height: AvailableSpace::Definite(300.0),
        };
        taffy::compute_root_layout(&mut tree, taffy_node_id(html), available_space);
        assert_eq!(line_count(&tree), 1);

        let narrow = tree.compute_block_child_layout(
            taffy_node_id(paragraph),
            LayoutInput {
                run_mode: RunMode::ComputeSize,
                known_dimensions: Size {
                    width: Some(65.0),
                    height: None,
                },
                parent_size: Size {
                    width: Some(384.0),
                    height: Some(300.0),
                },
                axis: RequestedAxis::Vertical,
                vertical_margins_are_collapsible: taffy::Line::TRUE,
                ..LayoutInput::HIDDEN
            },
            None,
        );
        assert!(narrow.size.height > 32.0);
        taffy::compute_root_layout(&mut tree, taffy_node_id(html), available_space);
        assert_eq!(line_count(&tree), 1);
    }
}
