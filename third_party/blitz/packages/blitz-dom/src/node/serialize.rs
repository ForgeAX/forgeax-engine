//! Serialization of nodes to HTML, and of inline `<svg>` subtrees to SVG source for usvg.

use html_escape::{encode_quoted_attribute_to_string, encode_text_to_string};
use markup5ever::{QualName, ns};
#[cfg(feature = "svg")]
use std::fmt::Write as _;
#[cfg(feature = "svg")]
use style::color::{AbsoluteColor, ColorSpace};
#[cfg(feature = "svg")]
use style::computed_values::{
    stroke_linecap::T as StrokeLinecap,
    stroke_linejoin::T as StrokeLinejoin,
    visibility::T as Visibility,
};
#[cfg(feature = "svg")]
use style::properties::ComputedValues;
#[cfg(feature = "svg")]
use style::values::computed::svg::{SVGLength, SVGPaint, SVGPaintKind, SVGWidth};
#[cfg(feature = "svg")]
use style::values::generics::svg::SVGOpacity;
#[cfg(feature = "svg")]
use style::values::specified::box_::Display;
use style_traits::values::ToCss;

use super::{ElementData, Node, NodeData};

#[derive(Clone, Copy)]
enum OutputStyle {
    Normal,
    Pretty,
}

#[derive(Clone, Copy)]
struct SerializeOpts {
    style: OutputStyle,
    /// Replace `currentColor` in attribute values with the element's computed `color`
    resolve_current_color: bool,
    /// Declare the `xlink` prefix on the root element so that the output is well-formed XML
    declare_xlink_ns: bool,
    /// Inject Stylo-computed CSS SVG properties (`fill`, `stroke`, `stroke-width`, etc.) so
    /// external stylesheet rules targeting inline `<svg>` elements cascade into `usvg`.
    resolve_svg_styles: bool,
}

impl SerializeOpts {
    const fn html(style: OutputStyle) -> Self {
        Self {
            style,
            resolve_current_color: false,
            declare_xlink_ns: false,
            resolve_svg_styles: false,
        }
    }
}

const XLINK_NS: &str = "http://www.w3.org/1999/xlink";

#[cfg(feature = "svg")]
fn format_srgb_color(color: &AbsoluteColor) -> (String, Option<f32>) {
    let [r, g, b, a] = *color.to_color_space(ColorSpace::Srgb).raw_components();
    let r8 = (r.clamp(0.0, 1.0) * 255.0).round() as u8;
    let g8 = (g.clamp(0.0, 1.0) * 255.0).round() as u8;
    let b8 = (b.clamp(0.0, 1.0) * 255.0).round() as u8;
    let alpha = (a < 1.0 - 1e-4).then_some(a.clamp(0.0, 1.0));
    (format!("rgb({r8},{g8},{b8})"), alpha)
}

#[cfg(feature = "svg")]
fn format_svg_paint(
    paint: &SVGPaint,
    current_color: &AbsoluteColor,
) -> Option<(String, Option<f32>)> {
    match &paint.kind {
        SVGPaintKind::None => Some(("none".to_string(), None)),
        SVGPaintKind::Color(c) => {
            let abs = c.resolve_to_absolute(current_color);
            Some(format_srgb_color(&abs))
        }
        SVGPaintKind::PaintServer(_) => Some((paint.to_css_string(), None)),
        SVGPaintKind::ContextFill | SVGPaintKind::ContextStroke => None,
    }
}

#[cfg(feature = "svg")]
fn has_presentation_attr(data: &ElementData, attr_name: &str) -> bool {
    data.attrs()
        .iter()
        .any(|a| a.name.ns == ns!() && a.name.local.as_str() == attr_name)
}

#[cfg(feature = "svg")]
fn write_computed_svg_style(
    out: &mut String,
    data: &ElementData,
    styles: &ComputedValues,
    parent_styles: Option<&ComputedValues>,
    nesting: usize,
) {
    let current_color = styles.clone_color();
    let svg = styles.get_inherited_svg();
    let parent_svg = parent_styles.map(|p| p.get_inherited_svg());

    let mut fill_color_alpha: Option<f32> = None;
    let emit_fill = svg.fill != SVGPaint::BLACK
        && (!has_presentation_attr(data, "fill")
            || parent_svg.is_none_or(|p| p.fill != svg.fill));
    if emit_fill {
        if let Some((paint_css, alpha)) = format_svg_paint(&svg.fill, &current_color) {
            let _ = write!(out, "fill:{paint_css};");
            fill_color_alpha = alpha;
        }
    }

    let base_fill_opacity = match svg.fill_opacity {
        SVGOpacity::Opacity(v) => Some(v),
        _ => None,
    };
    let fill_op_non_default = base_fill_opacity.is_some_and(|v| (v - 1.0).abs() > 1e-4)
        && (!has_presentation_attr(data, "fill-opacity")
            || parent_svg.is_none_or(|p| p.fill_opacity != svg.fill_opacity));
    if fill_op_non_default || fill_color_alpha.is_some() {
        let combined =
            base_fill_opacity.unwrap_or(1.0).clamp(0.0, 1.0) * fill_color_alpha.unwrap_or(1.0);
        let _ = write!(out, "fill-opacity:{combined};");
    }

    if svg.fill_rule != Default::default()
        && (!has_presentation_attr(data, "fill-rule")
            || parent_svg.is_none_or(|p| p.fill_rule != svg.fill_rule))
    {
        let _ = write!(out, "fill-rule:{};", svg.fill_rule.to_css_string());
    }

    let mut stroke_color_alpha: Option<f32> = None;
    let emit_stroke = svg.stroke != SVGPaint::default()
        && (!has_presentation_attr(data, "stroke")
            || parent_svg.is_none_or(|p| p.stroke != svg.stroke));
    if emit_stroke {
        if let Some((paint_css, alpha)) = format_svg_paint(&svg.stroke, &current_color) {
            let _ = write!(out, "stroke:{paint_css};");
            stroke_color_alpha = alpha;
        }
    }

    let base_stroke_opacity = match svg.stroke_opacity {
        SVGOpacity::Opacity(v) => Some(v),
        _ => None,
    };
    let stroke_op_non_default = base_stroke_opacity.is_some_and(|v| (v - 1.0).abs() > 1e-4)
        && (!has_presentation_attr(data, "stroke-opacity")
            || parent_svg.is_none_or(|p| p.stroke_opacity != svg.stroke_opacity));
    if stroke_op_non_default || stroke_color_alpha.is_some() {
        let combined =
            base_stroke_opacity.unwrap_or(1.0).clamp(0.0, 1.0) * stroke_color_alpha.unwrap_or(1.0);
        let _ = write!(out, "stroke-opacity:{combined};");
    }

    if svg.stroke_width != SVGWidth::one()
        && (!has_presentation_attr(data, "stroke-width")
            || parent_svg.is_none_or(|p| p.stroke_width != svg.stroke_width))
    {
        let _ = write!(out, "stroke-width:{};", svg.stroke_width.to_css_string());
    }

    if svg.stroke_linecap != StrokeLinecap::Butt
        && (!has_presentation_attr(data, "stroke-linecap")
            || parent_svg.is_none_or(|p| p.stroke_linecap != svg.stroke_linecap))
    {
        let _ = write!(
            out,
            "stroke-linecap:{};",
            svg.stroke_linecap.to_css_string()
        );
    }

    if svg.stroke_linejoin != StrokeLinejoin::Miter
        && (!has_presentation_attr(data, "stroke-linejoin")
            || parent_svg.is_none_or(|p| p.stroke_linejoin != svg.stroke_linejoin))
    {
        let _ = write!(
            out,
            "stroke-linejoin:{};",
            svg.stroke_linejoin.to_css_string()
        );
    }

    if (svg.stroke_miterlimit.0 - 4.0).abs() > 1e-4
        && (!has_presentation_attr(data, "stroke-miterlimit")
            || parent_svg.is_none_or(|p| p.stroke_miterlimit != svg.stroke_miterlimit))
    {
        let _ = write!(out, "stroke-miterlimit:{};", svg.stroke_miterlimit.0);
    }

    if svg.stroke_dasharray != Default::default()
        && (!has_presentation_attr(data, "stroke-dasharray")
            || parent_svg.is_none_or(|p| p.stroke_dasharray != svg.stroke_dasharray))
    {
        let _ = write!(
            out,
            "stroke-dasharray:{};",
            svg.stroke_dasharray.to_css_string()
        );
    }

    if svg.stroke_dashoffset != SVGLength::zero()
        && (!has_presentation_attr(data, "stroke-dashoffset")
            || parent_svg.is_none_or(|p| p.stroke_dashoffset != svg.stroke_dashoffset))
    {
        let _ = write!(
            out,
            "stroke-dashoffset:{};",
            svg.stroke_dashoffset.to_css_string()
        );
    }

    if nesting > 0 {
        let opacity = styles.get_effects().opacity;
        if (opacity - 1.0).abs() > 1e-4 && !has_presentation_attr(data, "opacity") {
            let _ = write!(out, "opacity:{opacity};");
        }
        if styles.clone_display() == Display::None && !has_presentation_attr(data, "display") {
            out.push_str("display:none;");
        }
        if styles.clone_visibility() != Visibility::Visible
            && !has_presentation_attr(data, "visibility")
        {
            out.push_str("visibility:hidden;");
        }
    }
}

fn replace_current_color(value: &str, replacement: &str) -> String {
    let mut out = value.replace("currentColor", replacement);
    if out.contains("currentcolor") {
        out = out.replace("currentcolor", replacement);
    }
    out
}

/// Writes an attribute's serialized name, per the HTML fragment serialization algorithm
fn write_attr_name(name: &QualName, writer: &mut String) {
    match name.ns {
        ns!() | ns!(html) => {}
        ns!(xml) => writer.push_str("xml:"),
        ns!(xmlns) if name.local.as_str() == "xmlns" => {}
        ns!(xmlns) => writer.push_str("xmlns:"),
        ns!(xlink) => writer.push_str("xlink:"),
        _ => {
            if let Some(prefix) = &name.prefix {
                writer.push_str(prefix);
                writer.push(':');
            }
        }
    }
    writer.push_str(&name.local);
}

fn is_xlink_ns_decl(name: &QualName) -> bool {
    (name.ns == ns!(xmlns) && name.local.as_str() == "xlink")
        || name.local.as_str() == "xmlns:xlink"
}

impl Node {
    /// Renders the HTML of this node and all its children as a `String` without extra whitespace.
    ///
    /// Example output:
    ///
    /// ```text
    /// <html><head /><body><main id="main"><div class="arbitrary-class" /></main></body></html>
    /// ```
    pub fn outer_html(&self) -> String {
        let mut output = String::new();
        self.write_outer_html(&mut output);
        output
    }

    /// Renders the HTML of this node and all its children as a `String` with whitespace for human
    /// readability.
    ///
    /// Example output:
    ///
    /// ```text
    /// <html>
    ///   <head />
    ///   <body>
    ///     <main id="main">
    ///       <div class="arbitrary-class" />
    ///     </main>
    ///   </body>
    /// </html>
    /// ```
    pub fn outer_html_pretty(&self) -> String {
        let mut output = String::new();
        self.write_outer_html_pretty(&mut output);
        output
    }

    pub fn write_outer_html(&self, writer: &mut String) {
        self.write_outer_html_in_style(
            writer,
            SerializeOpts::html(OutputStyle::Normal),
            0,
            false,
            None,
        );
    }

    pub fn write_outer_html_pretty(&self, writer: &mut String) {
        self.write_outer_html_in_style(
            writer,
            SerializeOpts::html(OutputStyle::Pretty),
            0,
            false,
            None,
        );
    }

    /// Serializes this `<svg>` subtree as a standalone SVG document for usvg, with
    /// `currentColor` resolved against each element's computed `color` and external CSS
    /// SVG styling (`fill`, `stroke`, `stroke-width`, etc.) cascaded from Stylo.
    #[cfg(all(test, feature = "svg"))]
    pub(crate) fn svg_source(&self) -> String {
        self.svg_source_with_node_ids().0
    }

    /// Serializes this `<svg>` subtree for `usvg` while binding rendered SVG nodes
    /// back to their originating DOM [`NodeId`]s: author `id` attributes are kept
    /// intact (recorded in the returned map so `url(#...)` / `<use>` references never
    /// break), and unnamed interactive/graphical elements receive a synthetic
    /// `__blitz_nid_<id>` tag.
    #[cfg(feature = "svg")]
    pub(crate) fn svg_source_with_node_ids(
        &self,
    ) -> (String, std::collections::HashMap<String, blitz_traits::node_id::NodeId>) {
        let mut output = String::new();
        let mut id_map = std::collections::HashMap::new();
        let opts = SerializeOpts {
            style: OutputStyle::Normal,
            resolve_current_color: true,
            declare_xlink_ns: true,
            resolve_svg_styles: true,
        };
        self.write_outer_html_in_style(&mut output, opts, 0, false, Some(&mut id_map));
        (output, id_map)
    }

    fn write_outer_html_in_style(
        &self,
        writer: &mut String,
        opts: SerializeOpts,
        nesting: usize,
        in_svg_defs: bool,
        mut svg_id_map: Option<&mut std::collections::HashMap<String, blitz_traits::node_id::NodeId>>,
    ) {
        const INDENT: &str = "  ";
        let style = opts.style;
        let has_children = !self.children.is_empty();
        let primary_styles = (opts.resolve_current_color || opts.resolve_svg_styles)
            .then(|| self.primary_styles())
            .flatten();
        let current_color = if opts.resolve_current_color {
            primary_styles
                .as_ref()
                .map(|s| s.clone_color().to_css_string())
        } else {
            None
        };

        match &self.data {
            NodeData::Document(_) | NodeData::DocumentFragment(_) => {}
            NodeData::Comment { .. } => {}
            NodeData::AnonymousBlock(_) => {}
            // NodeData::Doctype { name, .. } => write!(s, "DOCTYPE {name}"),
            NodeData::Text(data) => {
                if matches!(style, OutputStyle::Pretty) {
                    for _ in 0..nesting {
                        writer.push_str(INDENT);
                    }
                }
                let in_raw_text_element = self
                    .parent
                    .and_then(|id| self.tree()[id].data.downcast_element())
                    .is_some_and(|el| {
                        el.name.ns == ns!(html)
                            && ((el.name.local.as_str() == "noscript" && self.scripting_enabled())
                                || matches!(
                                    el.name.local.as_ref(),
                                    "style"
                                        | "script"
                                        | "xmp"
                                        | "iframe"
                                        | "noembed"
                                        | "noframes"
                                        | "plaintext"
                                ))
                    });
                if in_raw_text_element {
                    writer.push_str(data.content.as_str());
                } else {
                    encode_text_to_string(data.content.as_str(), writer);
                }
                if matches!(style, OutputStyle::Pretty) {
                    writer.push('\n');
                }
            }
            NodeData::Element(data) => {
                if matches!(style, OutputStyle::Pretty) {
                    for _ in 0..nesting {
                        writer.push_str(INDENT);
                    }
                }
                writer.push('<');
                writer.push_str(&data.name.local);

                if opts.declare_xlink_ns
                    && nesting == 0
                    && !data.attrs().iter().any(|attr| is_xlink_ns_decl(&attr.name))
                {
                    writer.push_str(" xmlns:xlink=\"");
                    writer.push_str(XLINK_NS);
                    writer.push('"');
                }

                #[cfg(feature = "svg")]
                let computed_svg_style = if opts.resolve_svg_styles {
                    if let Some(styles) = primary_styles.as_deref() {
                        let parent_styles = if nesting > 0 {
                            self.parent.and_then(|pid| self.tree()[pid].primary_styles())
                        } else {
                            None
                        };
                        let mut css = String::new();
                        write_computed_svg_style(
                            &mut css,
                            data,
                            styles,
                            parent_styles.as_deref().map(|v| &**v),
                            nesting,
                        );
                        css
                    } else {
                        String::new()
                    }
                } else {
                    String::new()
                };
                #[cfg(not(feature = "svg"))]
                let computed_svg_style = String::new();

                let mut wrote_style_attr = false;
                let mut has_author_id = false;
                for attr in data.attrs() {
                    if attr.name.ns == ns!() && attr.name.local.as_str() == "id" && !attr.value.is_empty() {
                        has_author_id = true;
                        if nesting > 0 && !in_svg_defs {
                            if let Some(map) = svg_id_map.as_deref_mut() {
                                map.entry(attr.value.clone()).or_insert(self.id);
                            }
                        }
                    }
                    writer.push(' ');
                    write_attr_name(&attr.name, writer);
                    writer.push_str("=\"");
                    let is_style_attr = attr.name.ns == ns!() && attr.name.local.as_str() == "style";
                    let lazy_style = if is_style_attr && data.style_attr_dirty {
                        data.serialized_style_attr()
                    } else {
                        None
                    };
                    let raw_attr_val: &str = lazy_style.as_deref().unwrap_or(&attr.value);
                    let base_value = match current_color.as_deref() {
                        Some(cc)
                            if raw_attr_val.contains("currentColor")
                                || raw_attr_val.contains("currentcolor") =>
                        {
                            Some(replace_current_color(raw_attr_val, cc))
                        }
                        _ => None,
                    };
                    let base_str = base_value.as_deref().unwrap_or(raw_attr_val);
                    if is_style_attr && !computed_svg_style.is_empty() {
                        wrote_style_attr = true;
                        let mut merged = String::with_capacity(
                            base_str.len() + computed_svg_style.len() + 1,
                        );
                        let trimmed = base_str.trim();
                        if !trimmed.is_empty() {
                            merged.push_str(trimmed);
                            if !trimmed.ends_with(';') {
                                merged.push(';');
                            }
                        }
                        merged.push_str(&computed_svg_style);
                        encode_quoted_attribute_to_string(&merged, writer);
                    } else {
                        encode_quoted_attribute_to_string(base_str, writer);
                    }
                    writer.push('"');
                }
                #[cfg(feature = "svg")]
                if nesting > 0
                    && !in_svg_defs
                    && !has_author_id
                    && svg_id_map.is_some()
                    && matches!(
                        data.name.local.as_ref(),
                        "path"
                            | "rect"
                            | "circle"
                            | "ellipse"
                            | "line"
                            | "polyline"
                            | "polygon"
                            | "image"
                            | "text"
                            | "use"
                            | "g"
                            | "a"
                    )
                {
                    let _ = write!(
                        writer,
                        " id=\"{}{}\"",
                        crate::node::svg::SYNTHETIC_SVG_NODE_ID_PREFIX,
                        self.id.as_u64()
                    );
                }
                if !computed_svg_style.is_empty() && !wrote_style_attr {
                    writer.push_str(" style=\"");
                    encode_quoted_attribute_to_string(&computed_svg_style, writer);
                    writer.push('"');
                }
                if !has_children {
                    writer.push_str(" /");
                }
                writer.push('>');
                if matches!(style, OutputStyle::Pretty) {
                    writer.push('\n');
                }

                if has_children {
                    let child_in_svg_defs = in_svg_defs
                        || (svg_id_map.is_some()
                            && matches!(
                                data.name.local.as_ref(),
                                "defs"
                                    | "clipPath"
                                    | "clippath"
                                    | "mask"
                                    | "pattern"
                                    | "marker"
                                    | "symbol"
                                    | "filter"
                                    | "linearGradient"
                                    | "lineargradient"
                                    | "radialGradient"
                                    | "radialgradient"
                            ));
                    for &child_id in &self.children {
                        self.tree()[child_id].write_outer_html_in_style(
                            writer,
                            opts,
                            nesting + 1,
                            child_in_svg_defs,
                            svg_id_map.as_deref_mut(),
                        );
                    }

                    if matches!(style, OutputStyle::Pretty) {
                        for _ in 0..nesting {
                            writer.push_str(INDENT);
                        }
                    }
                    writer.push_str("</");
                    writer.push_str(&data.name.local);
                    writer.push('>');
                    if matches!(style, OutputStyle::Pretty) {
                        writer.push('\n');
                    }
                }
            }
        }
    }
}

#[cfg(all(test, feature = "svg"))]
mod svg_css_tests {
    use crate::node::{ImageData, SpecialElementData};
    use crate::{Attribute, BaseDocument, DocumentConfig, NodeId, qual_name};
    use blitz_traits::shell::{ColorScheme, Viewport};

    fn attr(name: &str, value: &str) -> Attribute {
        Attribute {
            name: markup5ever::QualName::new(None, markup5ever::ns!(), markup5ever::LocalName::from(name)),
            value: value.to_string(),
        }
    }

    fn collect_usvg_paths(group: &usvg::Group, out: &mut Vec<(Option<[u8; 3]>, Option<f32>, Option<[u8; 3]>, Option<f32>)>) {
        for child in group.children() {
            match child {
                usvg::Node::Path(p) => {
                    let fill_rgb = p.fill().and_then(|f| match f.paint() {
                        usvg::Paint::Color(c) => Some([c.red, c.green, c.blue]),
                        _ => None,
                    });
                    let fill_op = p.fill().map(|f| f.opacity().get());
                    let stroke_rgb = p.stroke().and_then(|s| match s.paint() {
                        usvg::Paint::Color(c) => Some([c.red, c.green, c.blue]),
                        _ => None,
                    });
                    let stroke_w = p.stroke().map(|s| s.width().get());
                    out.push((fill_rgb, fill_op, stroke_rgb, stroke_w));
                }
                usvg::Node::Group(g) => collect_usvg_paths(g, out),
                _ => {}
            }
        }
    }

    fn build_svg_doc(css: &str, path_attrs: &[Vec<Attribute>], svg_attrs: Vec<Attribute>) -> (BaseDocument, NodeId) {
        let mut doc = BaseDocument::new(DocumentConfig {
            viewport: Some(Viewport::new(800, 400, 1.0, ColorScheme::Dark)),
            ..Default::default()
        });
        doc.add_user_agent_stylesheet(css);
        let root_id = doc.root_node().id;
        let mut m = doc.mutate();
        let html = m.create_element(qual_name!("html"), vec![attr("class", "mobile")]);
        let body = m.create_element(qual_name!("body"), vec![]);
        let ui = m.create_element(qual_name!("div"), vec![attr("id", "ui")]);
        let panel = m.create_element(qual_name!("div"), vec![attr("class", "panel realm")]);
        let svg_el = m.create_element(qual_name!("svg"), svg_attrs);
        let mut path_ids = Vec::new();
        for attrs in path_attrs {
            path_ids.push(m.create_element(qual_name!("path"), attrs.clone()));
        }
        m.append_children(svg_el, &path_ids);
        m.append_children(panel, &[svg_el]);
        m.append_children(ui, &[panel]);
        m.append_children(body, &[ui]);
        m.append_children(html, &[body]);
        m.append_children(root_id, &[html]);
        drop(m);
        doc.resolve(0.0);
        (doc, svg_el)
    }

    #[test]
    fn external_css_fill_stroke_and_nth_child_cascade_into_inline_svg() {
        let css = r#"
            html.mobile #ui .panel.realm .mobile-realm-chart path {
                fill: #334641;
                stroke: #82958a;
                stroke-width: 2;
            }
            html.mobile #ui .panel.realm .mobile-realm-chart path:nth-child(3n) {
                fill: #3a4c47;
            }
        "#;
        let paths = vec![
            vec![attr("d", "M0,0 L20,0 L20,20 Z")],
            vec![attr("d", "M30,0 L50,0 L50,20 Z")],
            vec![attr("d", "M60,0 L80,0 L80,20 Z")],
        ];
        let (doc, svg_id) = build_svg_doc(
            css,
            &paths,
            vec![
                attr("class", "mobile-realm-chart"),
                attr("viewBox", "0 0 100 40"),
            ],
        );
        let svg_src = doc.get_node(svg_id).unwrap().svg_source();
        assert!(svg_src.contains("fill:rgb(51,70,65);"), "svg_src={svg_src}");
        assert!(svg_src.contains("stroke:rgb(130,149,138);"), "svg_src={svg_src}");
        assert!(svg_src.contains("fill:rgb(58,76,71);"), "svg_src={svg_src}");

        let SpecialElementData::Image(img) = &doc.get_node(svg_id).unwrap().element_data().unwrap().special_data else {
            panic!("expected parsed inline SVG image data");
        };
        let ImageData::Svg(svg_data) = img.as_ref() else {
            panic!("expected Svg variant");
        };
        let mut parsed = Vec::new();
        collect_usvg_paths(svg_data.tree.root(), &mut parsed);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].0, Some([0x33, 0x46, 0x41]));
        assert_eq!(parsed[0].2, Some([0x82, 0x95, 0x8a]));
        assert_eq!(parsed[0].3, Some(2.0));
        assert_eq!(parsed[2].0, Some([0x3a, 0x4c, 0x47]));
    }

    #[test]
    fn external_css_current_color_and_rgba_alpha_parse_cleanly_in_usvg() {
        let css = r#"
            .tinted { color: #ff6600; }
            .tinted path { fill: rgba(16, 128, 255, 0.5); stroke: currentColor; stroke-width: 1.5; }
        "#;
        let (doc, svg_id) = build_svg_doc(
            css,
            &[vec![attr("d", "M0,0 L20,0 L20,20 Z")]],
            vec![attr("class", "tinted"), attr("viewBox", "0 0 40 40")],
        );
        let SpecialElementData::Image(img) = &doc.get_node(svg_id).unwrap().element_data().unwrap().special_data else {
            panic!("expected parsed inline SVG image data");
        };
        let ImageData::Svg(svg_data) = img.as_ref() else {
            panic!("expected Svg variant");
        };
        let mut parsed = Vec::new();
        collect_usvg_paths(svg_data.tree.root(), &mut parsed);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0, Some([16, 128, 255]));
        assert!((parsed[0].1.unwrap() - 0.5).abs() < 0.02);
        assert_eq!(parsed[0].2, Some([0xff, 0x66, 0x00]));
    }

    #[test]
    fn presentation_attributes_preserved_when_no_direct_css_override() {
        let css = r#"
            .inherited-fill { fill: #0000ff; }
        "#;
        let paths = vec![
            vec![attr("d", "M0,0 L10,0 L10,10 Z"), attr("fill", "none"), attr("stroke", "#00ff00")],
            vec![attr("d", "M20,0 L30,0 L30,10 Z")],
        ];
        let (doc, svg_id) = build_svg_doc(
            css,
            &paths,
            vec![attr("class", "inherited-fill"), attr("viewBox", "0 0 40 20")],
        );
        let SpecialElementData::Image(img) = &doc.get_node(svg_id).unwrap().element_data().unwrap().special_data else {
            panic!("expected parsed inline SVG image data");
        };
        let ImageData::Svg(svg_data) = img.as_ref() else {
            panic!("expected Svg variant");
        };
        let mut parsed = Vec::new();
        collect_usvg_paths(svg_data.tree.root(), &mut parsed);
        assert_eq!(parsed.len(), 2);
        // Path 0 keeps explicit presentation attribute `fill="none"` and `stroke="#00ff00"`.
        assert_eq!(parsed[0].0, None);
        assert_eq!(parsed[0].2, Some([0x00, 0xff, 0x00]));
        // Path 1 inherits CSS `fill: #0000ff` from `<svg class="inherited-fill">`.
        assert_eq!(parsed[1].0, Some([0x00, 0x00, 0xff]));
    }

    #[test]
    fn merges_with_existing_inline_style_without_duplicate_attribute() {
        let css = r#"
            .merge-test path { stroke: #112233; }
        "#;
        let paths = vec![vec![
            attr("d", "M0,0 L10,0 L10,10 Z"),
            attr("style", "fill: #445566"),
        ]];
        let (doc, svg_id) = build_svg_doc(
            css,
            &paths,
            vec![attr("class", "merge-test"), attr("viewBox", "0 0 20 20")],
        );
        let svg_src = doc.get_node(svg_id).unwrap().svg_source();
        assert_eq!(svg_src.matches(" style=\"").count(), 1, "must not duplicate style attr: {svg_src}");
        let SpecialElementData::Image(img) = &doc.get_node(svg_id).unwrap().element_data().unwrap().special_data else {
            panic!("expected parsed inline SVG image data");
        };
        let ImageData::Svg(svg_data) = img.as_ref() else {
            panic!("expected Svg variant");
        };
        let mut parsed = Vec::new();
        collect_usvg_paths(svg_data.tree.root(), &mut parsed);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0, Some([0x44, 0x55, 0x66]));
        assert_eq!(parsed[0].2, Some([0x11, 0x22, 0x33]));
    }
}
