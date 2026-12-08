//! Persistent headless DOM. JavaScript wraps these generational core identities;
//! it never owns a second tree or a layout implementation.
use anyrender::{ImageRenderer, PaintScene};
use anyrender_vello_cpu::VelloCpuImageRenderer;
use blitz_dom::node::{ImageData, RasterImageData, SpecialElementData};
use blitz_dom::{DocumentConfig, Node, NodeData, NodeId, QualName, StyleThreading};
use std::sync::Arc;
pub mod canvas2d;
#[cfg(test)]
mod control_tests;
#[cfg(test)]
mod focus_tests;
#[cfg(test)]
mod form_tests;
mod gpu;
#[cfg(test)]
mod image_tests;
mod resources;
#[cfg(test)]
mod scroll_tests;
#[cfg(test)]
mod text_tests;
use blitz_html::HtmlDocument;
use blitz_paint::paint_scene;
use blitz_traits::shell::{ColorScheme, Viewport};
use cursor_icon::CursorIcon;
use resources::Resources;
#[cfg(feature = "wasm")]
use serde::Serialize;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

pub use canvas2d::{Canvas2D, register_canvas_font};

fn name(local: &str, element: bool) -> QualName {
    QualName::new(
        None,
        if element {
            blitz_dom::ns!(html)
        } else {
            blitz_dom::ns!()
        },
        local.into(),
    )
}

fn viewport(width: u32, height: u32, scale: f32) -> Result<Viewport, String> {
    if width == 0
        || height == 0
        || width > 4096
        || height > 4096
        || !scale.is_finite()
        || scale <= 0.0
    {
        return Err("ui-invalid-viewport: dimensions must be 1..4096 and scale positive".into());
    }
    Ok(Viewport::new(width, height, scale, ColorScheme::Light))
}

enum Painter {
    Cpu(VelloCpuImageRenderer),
    #[cfg(any(feature = "wasm", test))]
    Gpu(gpu::GpuPainter),
}

#[cfg(feature = "multithreading")]
static STYLO_PARALLEL_RESOLVE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(feature = "gpu-wgpu")]
#[derive(Default, Clone, Copy, Debug)]
pub struct UiPaintProfile {
    pub resolve_us: u64,
    pub paint_scene_us: u64,
    pub uploaded_image_bytes: u64,
    pub image_count: u32,
    pub dirty_paints: u64,
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub struct UiDocument {
    document: HtmlDocument,
    resources: Arc<Resources>,
    painter: Option<Painter>,
    #[cfg(feature = "gpu-wgpu")]
    gpu_image_cache: gpu::DirectGpuImageCache,
    #[cfg(feature = "gpu-wgpu")]
    paint_profile: UiPaintProfile,
    time_ms: f64,
    dirty: bool,
    layout_resolved: bool,
    layout_version: u64,
    has_detached_candidates: bool,
}

fn parse_css_px(value: &str) -> f64 {
    value
        .split_whitespace()
        .next()
        .and_then(|tok| tok.strip_suffix("px").unwrap_or(tok).parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .unwrap_or(0.0)
}

impl UiDocument {
    fn node(&self, id: u64) -> Result<&Node, String> {
        self.document
            .get_node(NodeId::from_u64(id))
            .ok_or_else(|| "ui-stale-node: node identity is no longer live".into())
    }

    fn element(&self, id: u64) -> Result<&Node, String> {
        let node = self.node(id)?;
        if !node.is_element() {
            return Err("ui-invalid-node: expected an element".into());
        }
        Ok(node)
    }

    fn check_insertion(&self, parent: u64, child: u64) -> Result<(), String> {
        if !matches!(self.node_type(parent)?, 1 | 11) {
            return Err("HierarchyRequestError: parent cannot contain children".into());
        }
        self.node(child)?;
        let mut ancestor = Some(NodeId::from_u64(parent));
        while let Some(id) = ancestor {
            if id.as_u64() == child {
                return Err("HierarchyRequestError: insertion would create a cycle".into());
            }
            ancestor = self
                .document
                .get_node(id)
                .and_then(|node| node.parent.or(node.shadow_host_id()));
        }
        if child == self.root() || self.node(child)?.shadow_host_id().is_some() {
            return Err("HierarchyRequestError: cannot insert document".into());
        }
        Ok(())
    }

    /// Cursor for the most recently resolved hover style. An empty hover uses the arrow.
    pub fn resolved_cursor(&self) -> Option<CursorIcon> {
        let hovered = self
            .document
            .get_hover_node_id()
            .and_then(|id| self.document.get_node(id));
        if hovered.is_some_and(|node| node.flags.is_in_document()) {
            self.document.get_cursor()
        } else {
            Some(CursorIcon::Default)
        }
    }

    #[inline]
    fn mark_dirty(&mut self) {
        self.dirty = true;
        self.layout_resolved = false;
        self.layout_version = self.layout_version.wrapping_add(1);
    }

    #[inline]
    fn mark_dirty_if(&mut self, changed: bool) {
        if changed {
            self.mark_dirty();
        }
    }

    fn resolve(&mut self) {
        if self.document.prune_expired_scrollbars() {
            self.mark_dirty();
        }
        if self.layout_resolved {
            return;
        }
        // Stylo takes seconds. The public host clock and binding take milliseconds.
        // Serialize parallel Stylo traversal across multiple documents to avoid Stylo's
        // global rayon pool RefCell contention (blitz#430) while keeping multi-core speedup.
        #[cfg(feature = "multithreading")]
        let _stylo_guard = STYLO_PARALLEL_RESOLVE_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.document.resolve(self.time_ms / 1000.0);
        if self
            .document
            .get_focussed_node_id()
            .is_some_and(|id| !self.document.can_focus(id))
        {
            self.document.clear_focus();
            self.document.resolve(self.time_ms / 1000.0);
        }
        self.layout_resolved = true;
    }
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
impl UiDocument {
    #[cfg_attr(feature = "wasm", wasm_bindgen(constructor))]
    pub fn new(
        html: &str,
        width: u32,
        height: u32,
        scale: f32,
        font: Vec<u8>,
    ) -> Result<UiDocument, String> {
        Self::with_resources(html, width, height, scale, font, None, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_resources(
        html: &str,
        width: u32,
        height: u32,
        scale: f32,
        font: Vec<u8>,
        font_family: Option<String>,
        base_url: Option<String>,
    ) -> Result<UiDocument, String> {
        let viewport = viewport(width, height, scale)?;
        if let Some(url) = &base_url {
            blitz_traits::net::Url::parse(url)
                .map_err(|error| format!("ui-invalid-base-url: {error}"))?;
        }
        let font_ctx = blitz_dom::build_font_ctx_with_family(
            &font,
            font_family.as_deref(),
            cfg!(any(target_vendor = "apple", target_os = "android")),
        )
        .map_err(|error| format!("ui-invalid-font: {error}"))?;
        let resources = Arc::new(Resources::default());
        #[cfg(feature = "multithreading")]
        let style_threading = StyleThreading::Parallel;
        #[cfg(not(feature = "multithreading"))]
        let style_threading = StyleThreading::Sequential;
        Ok(Self {
            document: HtmlDocument::from_html(
                html,
                DocumentConfig {
                    scripting_enabled: true,
                    viewport: Some(viewport),
                    style_threading,
                    font_ctx: Some(font_ctx),
                    base_url,
                    net_provider: Some(resources.clone()),
                    html_parser_provider: Some(Arc::new(blitz_html::HtmlProvider)),
                    ..Default::default()
                },
            ),
            resources,
            painter: None,
            #[cfg(feature = "gpu-wgpu")]
            gpu_image_cache: gpu::DirectGpuImageCache::new(),
            #[cfg(feature = "gpu-wgpu")]
            paint_profile: UiPaintProfile::default(),
            time_ms: 0.0,
            dirty: true,
            layout_resolved: false,
            layout_version: 1,
            has_detached_candidates: false,
        })
    }

    pub fn resource_requests(&mut self) -> Vec<u32> {
        if !self.layout_resolved {
            self.resolve();
        }
        self.resources.take_requests()
    }

    pub fn resource_url(&self, id: u32) -> Result<String, String> {
        self.resources.url(id)
    }

    pub fn resource_response(&mut self, id: u32, bytes: Vec<u8>) -> Result<(), String> {
        self.resources.complete(id, Ok(bytes))?;
        self.document.handle_messages();
        self.mark_dirty();
        Ok(())
    }

    pub fn resource_failed(&mut self, id: u32, message: String) -> Result<(), String> {
        self.resources.complete(id, Err(message))?;
        self.document.handle_messages();
        self.mark_dirty();
        Ok(())
    }

    /// Alternating URL/message pairs, drained after each transport batch.
    pub fn resource_errors(&mut self) -> Vec<String> {
        self.document
            .take_resource_errors()
            .into_iter()
            .flat_map(|(url, message)| [url.unwrap_or_default(), message])
            .collect()
    }

    pub fn root(&self) -> u64 {
        self.document.root_node().id.as_u64()
    }
    pub fn document_element(&self) -> u64 {
        self.document.root_element().id.as_u64()
    }
    pub fn node_type(&self, id: u64) -> Result<u8, String> {
        Ok(match &self.node(id)?.data {
            NodeData::Element(_) => 1,
            NodeData::Text(_) => 3,
            NodeData::Comment { .. } => 8,
            NodeData::Document(_) => 9,
            NodeData::DocumentFragment(_) => 11,
            _ => return Err("ui-internal-node: layout nodes are not DOM nodes".into()),
        })
    }
    pub fn clone_node(&mut self, id: u64, deep: bool) -> Result<u64, String> {
        let node = self.node(id)?;
        if node.shadow_host_id().is_some() || self.node_type(id)? == 9 {
            return Err("NotSupportedError: cannot clone document or shadow root".into());
        }
        self.has_detached_candidates = true;
        Ok(self
            .document
            .clone_node(NodeId::from_u64(id), deep)
            .as_u64())
    }
    pub fn template_content(&mut self, id: u64) -> Result<u64, String> {
        if self.tag_name(id)? != "template" {
            return Err("ui-invalid-node: expected template element".into());
        }
        Ok(self
            .document
            .mutate()
            .template_contents(NodeId::from_u64(id))
            .as_u64())
    }
    pub fn tag_name(&self, id: u64) -> Result<String, String> {
        Ok(self
            .element(id)?
            .element_data()
            .unwrap()
            .name
            .local
            .to_string())
    }
    pub fn namespace_uri(&self, id: u64) -> Result<Option<String>, String> {
        let element = self.element(id)?.element_data().unwrap();
        Ok((element.name.ns != blitz_dom::ns!()).then(|| element.name.ns.to_string()))
    }
    pub fn parent(&self, id: u64) -> Result<u64, String> {
        Ok(self.node(id)?.parent.map_or(0, NodeId::as_u64))
    }
    pub fn children(&self, id: u64) -> Result<Vec<u64>, String> {
        Ok(self
            .node(id)?
            .children
            .iter()
            .map(|id| id.as_u64())
            .collect())
    }
    pub fn query(&self, scope: u64, selector: &str) -> Result<Vec<u64>, String> {
        self.node(scope)?;
        self.document
            .query_selector_all_in(NodeId::from_u64(scope), selector)
            .map(|ids| ids.into_iter().map(NodeId::as_u64).collect())
            .map_err(|error| format!("SyntaxError: {error:?}"))
    }
    pub fn matches(&self, id: u64, selector: &str) -> Result<bool, String> {
        self.element(id)?;
        self.document
            .matches_selector(NodeId::from_u64(id), selector)
            .map_err(|error| format!("SyntaxError: {error:?}"))
    }
    pub fn create_element(&mut self, tag: &str) -> Result<u64, String> {
        if tag.is_empty()
            || !tag
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err("InvalidCharacterError: invalid element name".into());
        }
        self.has_detached_candidates = true;
        Ok(self
            .document
            .mutate()
            .create_element(name(&tag.to_ascii_lowercase(), true), vec![])
            .as_u64())
    }
    pub fn create_element_ns(&mut self, namespace: Option<String>, tag: &str) -> Result<u64, String> {
        let (prefix, local) = tag
            .split_once(':')
            .map_or((None, tag), |(prefix, local)| (Some(prefix), local));
        let is_name = |value: &str| {
            let mut chars = value.chars();
            chars.next().is_some_and(|c| c.is_alphabetic() || c == '_')
                && chars.all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'))
        };
        if !is_name(local) || prefix.is_some_and(|prefix| !is_name(prefix)) {
            return Err("InvalidCharacterError: invalid qualified element name".into());
        }
        let namespace = namespace.filter(|value| !value.is_empty());
        let xml = "http://www.w3.org/XML/1998/namespace";
        let xmlns = "http://www.w3.org/2000/xmlns/";
        if (prefix.is_some() && namespace.is_none())
            || (prefix == Some("xml") && namespace.as_deref() != Some(xml))
            || ((prefix == Some("xmlns") || tag == "xmlns") != (namespace.as_deref() == Some(xmlns)))
        {
            return Err("NamespaceError: invalid namespace for qualified element name".into());
        }
        let name = QualName::new(
            prefix.map(blitz_dom::Prefix::from),
            namespace.as_deref().map_or_else(|| blitz_dom::ns!(), blitz_dom::Namespace::from),
            local.into(),
        );
        self.has_detached_candidates = true;
        Ok(self.document.mutate().create_element(name, vec![]).as_u64())
    }
    pub fn create_text(&mut self, text: &str) -> u64 {
        self.has_detached_candidates = true;
        self.document.mutate().create_text_node(text).as_u64()
    }
    pub fn create_fragment(&mut self) -> u64 {
        self.has_detached_candidates = true;
        self.document.mutate().create_document_fragment().as_u64()
    }
    pub fn attach_shadow(&mut self, id: u64) -> Result<u64, String> {
        self.element(id)?;
        let root = self.document.mutate().attach_shadow(NodeId::from_u64(id))?;
        self.mark_dirty();
        Ok(root.as_u64())
    }
    pub fn shadow_root(&self, id: u64) -> Result<u64, String> {
        Ok(self.element(id)?.shadow_root_id().map_or(0, NodeId::as_u64))
    }
    pub fn shadow_host(&self, id: u64) -> Result<u64, String> {
        Ok(self.node(id)?.shadow_host_id().map_or(0, NodeId::as_u64))
    }
    pub fn attribute(&self, id: u64, attr: &str) -> Result<Option<String>, String> {
        let element = self.element(id)?.element_data().unwrap();
        let name = if element.name.ns == blitz_dom::ns!(html) {
            blitz_dom::LocalName::from(attr.to_ascii_lowercase())
        } else {
            blitz_dom::LocalName::from(attr)
        };
        Ok(element.attr(name).map(str::to_string))
    }
    pub fn attribute_names(&self, id: u64) -> Result<Vec<String>, String> {
        Ok(self
            .element(id)?
            .element_data()
            .unwrap()
            .attrs()
            .iter()
            .map(|a| a.name.local.to_string())
            .collect())
    }
    pub fn set_attribute(
        &mut self,
        id: u64,
        attr: &str,
        value: Option<String>,
    ) -> Result<(), String> {
        self.element(id)?;
        if attr.is_empty()
            || attr
                .chars()
                .any(|c| c.is_whitespace() || "\"'>/=\0".contains(c))
        {
            return Err("InvalidCharacterError: invalid attribute name".into());
        }
        let attr = if self.element(id)?.element_data().unwrap().name.ns == blitz_dom::ns!(html) {
            attr.to_ascii_lowercase()
        } else {
            attr.to_owned()
        };
        if self.attribute(id, &attr)? == value {
            return Ok(());
        }
        let mut mutation = self.document.mutate();
        match value {
            Some(value) => mutation.set_attribute(NodeId::from_u64(id), name(&attr, false), &value),
            None => mutation.clear_attribute(NodeId::from_u64(id), name(&attr, false)),
        }
        drop(mutation);
        self.mark_dirty();
        Ok(())
    }
    pub fn insert(&mut self, parent: u64, child: u64, before: u64) -> Result<(), String> {
        self.check_insertion(parent, child)?;
        if before != 0 && self.parent(before)? != parent {
            return Err("NotFoundError: reference is not a child".into());
        }
        if child == before {
            return Ok(());
        }
        let mut mutation = self.document.mutate();
        mutation.remove_node(NodeId::from_u64(child));
        if before == 0 {
            mutation.append_children(NodeId::from_u64(parent), &[NodeId::from_u64(child)]);
        } else {
            mutation.insert_nodes_before(NodeId::from_u64(before), &[NodeId::from_u64(child)]);
        }
        drop(mutation);
        self.mark_dirty();
        Ok(())
    }
    pub fn remove(&mut self, id: u64) -> Result<(), String> {
        self.node(id)?;
        if id == self.root() {
            return Err("HierarchyRequestError: cannot remove document".into());
        }
        self.document.mutate().remove_node(NodeId::from_u64(id));
        self.has_detached_candidates = true;
        self.mark_dirty();
        Ok(())
    }
    pub fn text_content(&self, id: u64) -> Result<String, String> {
        Ok(self.node(id)?.text_content())
    }
    pub fn set_text_content(&mut self, id: u64, text: &str) -> Result<(), String> {
        let node_type = self.node_type(id)?;
        if !matches!(node_type, 1 | 3 | 11) {
            return Err("ui-unsupported-operation: textContent setter on this node".into());
        }
        if self.text_content(id)? == text {
            return Ok(());
        }
        // Fast path: mutate an existing single text child in place rather than tearing down
        // and recreating the child node via `replace_children`, which forces heavier Stylo/box
        // invalidation on high-frequency HUD counters and labels.
        let single_text_child = if node_type == 1 && !text.is_empty() {
            self.node(id).ok().and_then(|node| {
                if node.children.len() == 1 {
                    let child_id = node.children[0];
                    self.document
                        .get_node(child_id)
                        .filter(|c| matches!(c.data, NodeData::Text(_)))
                        .map(|_| child_id)
                } else {
                    None
                }
            })
        } else {
            None
        };
        let mut mutation = self.document.mutate();
        if node_type == 3 {
            mutation.set_node_text(NodeId::from_u64(id), text);
            drop(mutation);
        } else if let Some(child_id) = single_text_child {
            mutation.set_node_text(child_id, text);
            drop(mutation);
        } else {
            let children = if text.is_empty() {
                vec![]
            } else {
                vec![mutation.create_text_node(text)]
            };
            mutation.replace_children(NodeId::from_u64(id), &children);
            drop(mutation);
            self.has_detached_candidates = true;
        }
        self.mark_dirty();
        Ok(())
    }
    pub fn inner_html(&self, id: u64) -> Result<String, String> {
        let mut output = String::new();
        let node = self.node(id)?;
        let node = node
            .element_data()
            .and_then(|element| element.template_contents)
            .and_then(|id| self.document.get_node(id))
            .unwrap_or(node);
        for child in &node.children {
            self.document
                .get_node(*child)
                .unwrap()
                .write_outer_html(&mut output);
        }
        Ok(output)
    }
    pub fn set_inner_html(&mut self, id: u64, html: &str) -> Result<(), String> {
        if !matches!(self.node_type(id)?, 1 | 11) {
            return Err("ui-invalid-node: innerHTML requires element or fragment".into());
        }
        if self.inner_html(id)? == html {
            return Ok(());
        }
        self.document
            .mutate()
            .set_inner_html(NodeId::from_u64(id), html);
        self.has_detached_candidates = true;
        self.mark_dirty();
        Ok(())
    }
    pub fn style_value(&self, id: u64, property: &str) -> Result<String, String> {
        Ok(self
            .document
            .style_attr_get_property(&self.attribute(id, "style")?.unwrap_or_default(), property))
    }
    pub fn set_style(
        &mut self,
        id: u64,
        property: &str,
        value: &str,
        priority: &str,
    ) -> Result<(), String> {
        let previous = self.attribute(id, "style")?.unwrap_or_default();
        if !priority.is_empty() && !priority.eq_ignore_ascii_case("important") {
            return Ok(());
        }
        let next =
            self.document
                .style_attr_set_property(&previous, property, value, !priority.is_empty());
        match next {
            Some(next) => self.set_attribute(id, "style", Some(next)),
            None => Ok(()),
        }
    }
    pub fn computed_style(&mut self, id: u64, property: &str) -> Result<String, String> {
        self.element(id)?;
        self.resolve();
        Ok(self
            .document
            .resolved_style_value(NodeId::from_u64(id), property))
    }
    pub fn rect(&mut self, id: u64) -> Result<Vec<f64>, String> {
        self.element(id)?;
        self.resolve();
        let rect = self
            .document
            .get_client_bounding_rect(NodeId::from_u64(id))
            .ok_or("ui-layout-unavailable: element has no box")?;
        Ok(vec![rect.x, rect.y, rect.width, rect.height])
    }
    pub fn set_viewport(&mut self, width: u32, height: u32, scale: f32) -> Result<(), String> {
        let mut viewport = viewport(width, height, scale)?;
        let previous = self.document.get_viewport();
        viewport.prefers_reduced_motion = previous.prefers_reduced_motion;
        viewport.safe_area_insets = previous.safe_area_insets;
        self.document.set_viewport(viewport);
        if let Some(Painter::Cpu(painter)) = self.painter.as_mut() {
            painter.resize(width, height);
        }
        self.mark_dirty();
        Ok(())
    }
    pub fn set_safe_area_insets(&mut self, top: f32, right: f32, bottom: f32, left: f32) -> Result<(), String> {
        let insets = [top, right, bottom, left];
        if insets.iter().any(|inset| !inset.is_finite() || *inset < 0.0) {
            return Err("ui-invalid-viewport: safe-area insets must be finite nonnegative CSS pixels".into());
        }
        let mut viewport = self.document.get_viewport();
        if viewport.safe_area_insets != insets {
            viewport.safe_area_insets = insets;
            self.document.set_viewport(viewport);
            self.mark_dirty();
        }
        Ok(())
    }
    pub fn set_reduced_motion(&mut self, reduce: bool) {
        let mut viewport = self.document.get_viewport().clone();
        if viewport.prefers_reduced_motion != reduce {
            viewport.prefers_reduced_motion = reduce;
            self.document.set_viewport(viewport);
            self.mark_dirty();
        }
    }
    pub fn set_time(&mut self, time_ms: f64) -> Result<(), String> {
        if !time_ms.is_finite() || time_ms < self.time_ms {
            return Err("ui-invalid-clock: expected monotonic milliseconds".into());
        }
        if time_ms != self.time_ms && self.document.is_animating() {
            self.mark_dirty();
        }
        self.time_ms = time_ms;
        Ok(())
    }
    pub fn show_validation_message(&mut self, id: u64, message: &str) -> Result<(), String> {
        self.element(id)?;
        self.resolve();
        self.document
            .show_validation_message(NodeId::from_u64(id), message);
        self.mark_dirty();
        Ok(())
    }
    pub fn can_focus(&mut self, id: u64) -> Result<bool, String> {
        self.element(id)?;
        self.resolve();
        Ok(self.document.can_focus(NodeId::from_u64(id)))
    }
    pub fn sequential_focus_target(&mut self, reverse: bool) -> u64 {
        self.resolve();
        self.document
            .sequential_focus_target(reverse)
            .map_or(0, |id| id.as_u64())
    }
    pub fn focus(&mut self, id: u64, by_pointer: bool) -> Result<(), String> {
        if id == 0 {
            self.document.clear_focus();
        } else {
            self.element(id)?;
            self.resolve();
            if by_pointer {
                self.document.set_focus_by_pointer(NodeId::from_u64(id));
            } else {
                self.document.set_focus_to(NodeId::from_u64(id));
            }
        }
        self.mark_dirty();
        Ok(())
    }
    pub fn select_input_text(&mut self, id: u64) -> Result<bool, String> {
        self.element(id)?;
        self.resolve();
        let node_id = NodeId::from_u64(id);
        if self.document.get_focussed_node_id() != Some(node_id)
            || self
                .element(id)?
                .element_data()
                .unwrap()
                .text_input_data()
                .is_none()
        {
            return Ok(false);
        }
        self.document
            .with_text_input(node_id, |mut driver| driver.select_all());
        self.mark_dirty();
        Ok(true)
    }
    pub fn keyboard_focus(&mut self) {
        let changed = self.document.use_keyboard_focus();
        self.mark_dirty_if(changed);
    }
    pub fn set_hover(&mut self, id: u64) -> Result<(), String> {
        self.update_hover(id, None)
    }
    pub fn set_hover_at(&mut self, id: u64, x: f64, y: f64) -> Result<(), String> {
        self.update_hover(id, Some((x as f32, y as f32)))
    }
    fn update_hover(&mut self, id: u64, position: Option<(f32, f32)>) -> Result<(), String> {
        let target = (id != 0).then(|| NodeId::from_u64(id));
        if id != 0 {
            self.element(id)?;
        }
        let hover_changed = self.document.set_hover_element(target);
        self.mark_dirty_if(hover_changed);
        let stepper = position
            .filter(|_| target.and_then(|id| self.document.get_node(id))
                .is_some_and(|node| node.number_stepper_rect().is_some()))
            .and_then(|(x, y)| self.document.hit(x, y))
            .filter(|hit| Some(hit.node_id) == target)
            .and_then(|hit| self.document.number_stepper_part(&hit));
        let stepper_changed = self.document.set_number_stepper_hover(stepper);
        self.mark_dirty_if(stepper_changed);
        Ok(())
    }
    pub fn set_active(&mut self, id: u64) -> Result<(), String> {
        if id != 0 {
            self.element(id)?;
        }
        let active_changed = self
            .document
            .set_active_element((id != 0).then(|| NodeId::from_u64(id)));
        self.mark_dirty_if(active_changed);
        Ok(())
    }
    /// Returns `[padLeft, padTop, contentWidth, contentHeight, borderWidth, borderHeight, isVertical]`
    /// in one native call after resolving layout at most once per dirty revision.
    pub fn resize_box_metrics(&mut self, id: u64) -> Result<Vec<f64>, String> {
        self.element(id)?;
        self.resolve();
        let node = self.node(id)?;
        let node_id = NodeId::from_u64(id);
        let client_w = if node.has_boxes() {
            f64::from(node.client_width())
        } else {
            0.0
        };
        let client_h = if node.has_boxes() {
            f64::from(node.client_height())
        } else {
            0.0
        };
        let has_box = self
            .document
            .get_client_bounding_rect(node_id)
            .is_some_and(|r| r.width != 0.0 || r.height != 0.0);
        let (pad_l, pad_t, pad_r, pad_b, brd_l, brd_r, brd_t, brd_b) = if has_box {
            (
                parse_css_px(&self.document.resolved_style_value(node_id, "padding-left")),
                parse_css_px(&self.document.resolved_style_value(node_id, "padding-top")),
                parse_css_px(&self.document.resolved_style_value(node_id, "padding-right")),
                parse_css_px(&self.document.resolved_style_value(node_id, "padding-bottom")),
                parse_css_px(&self.document.resolved_style_value(node_id, "border-left-width")),
                parse_css_px(&self.document.resolved_style_value(node_id, "border-right-width")),
                parse_css_px(&self.document.resolved_style_value(node_id, "border-top-width")),
                parse_css_px(&self.document.resolved_style_value(node_id, "border-bottom-width")),
            )
        } else {
            (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
        };
        let content_w = (client_w - pad_l - pad_r).max(0.0);
        let content_h = (client_h - pad_t - pad_b).max(0.0);
        let border_w = client_w + brd_l + brd_r;
        let border_h = client_h + brd_t + brd_b;
        let vertical = if self
            .document
            .resolved_style_value(node_id, "writing-mode")
            .starts_with("vertical")
        {
            1.0
        } else {
            0.0
        };
        Ok(vec![
            pad_l, pad_t, content_w, content_h, border_w, border_h, vertical,
        ])
    }
    pub fn scroll_metrics(&mut self, id: u64) -> Result<Vec<f64>, String> {
        self.element(id)?;
        self.resolve();
        let node = self.node(id)?;
        if !node.has_boxes() {
            return Ok(vec![0.0; 8]);
        }
        let offset = if id == self.document_element() {
            self.document.viewport_scroll()
        } else {
            node.scroll_position()
        };
        Ok(vec![
            offset.x,
            offset.y,
            f64::from(node.scroll_width()),
            f64::from(node.scroll_height()),
            f64::from(node.client_width()),
            f64::from(node.client_height()),
            f64::from(node.client_left()),
            f64::from(node.client_top()),
        ])
    }
    pub fn scroll_to(&mut self, id: u64, x: f64, y: f64) -> Result<(), String> {
        self.element(id)?;
        if !x.is_finite() || !y.is_finite() {
            return Err("ui-invalid-coordinate: expected finite coordinates".into());
        }
        self.resolve();
        self.document.scroll_to(
            NodeId::from_u64(id),
            x,
            y,
            blitz_dom::ScrollBehavior::Instant,
        );
        self.mark_dirty();
        Ok(())
    }
    pub fn scroll_into_view(
        &mut self,
        id: u64,
        block: &str,
        inline: &str,
    ) -> Result<Vec<u64>, String> {
        use blitz_dom::ScrollLogicalPosition;
        let alignment = |value| match value {
            "start" => Ok(ScrollLogicalPosition::Start),
            "center" => Ok(ScrollLogicalPosition::Center),
            "center-if-needed" => Ok(ScrollLogicalPosition::CenterIfNeeded),
            "end" => Ok(ScrollLogicalPosition::End),
            "nearest" => Ok(ScrollLogicalPosition::Nearest),
            _ => Err(
                "ui-invalid-scroll-alignment: expected start, center, end or nearest".to_owned(),
            ),
        };
        let block = alignment(block)?;
        let inline = alignment(inline)?;
        self.element(id)?;
        self.resolve();
        let changed = self.document.scroll_into_view(
            NodeId::from_u64(id),
            blitz_dom::ScrollBehavior::Instant,
            block,
            inline,
        );
        self.mark_dirty_if(!changed.is_empty());
        Ok(changed.into_iter().map(NodeId::as_u64).collect())
    }
    /// CSS/wheel deltas are positive towards larger scroll offsets. Return the
    /// actual core scrollers, so JS dispatches events after releasing the borrow.
    pub fn scroll_by_user(&mut self, id: u64, x: f64, y: f64) -> Result<Vec<u64>, String> {
        self.element(id)?;
        if !x.is_finite() || !y.is_finite() {
            return Err("ui-invalid-coordinate: expected finite coordinates".into());
        }
        self.resolve();
        let mut changed = Vec::new();
        let scrolled = self
            .document
            .scroll_node_by_has_changed(NodeId::from_u64(id), -x, -y, |event| {
                changed.push(event.target.as_u64())
            });
        self.mark_dirty_if(scrolled);
        Ok(changed)
    }
    /// Snapshot direct-manipulation pan permissions at pointerdown. Bit 0 is X,
    /// bit 1 is Y. Wheel/programmatic scrolling has independent semantics.
    pub fn touch_pan_axes(&mut self, id: u64) -> Result<u8, String> {
        self.element(id)?;
        self.resolve();
        let (x, y) = blitz_dom::touch_action_pan_axes(&self.document, NodeId::from_u64(id));
        Ok(u8::from(x) | (u8::from(y) << 1))
    }

    /// Handle native scrollbar chrome before delivering pointer events to DOM content.
    /// `Some` means the scrollbar captured the event, with any scroll targets that changed.
    #[cfg(feature = "scrollbars")]
    pub fn scrollbar_pointer(&mut self, phase: &str, x: f32, y: f32) -> Result<Option<Vec<u64>>, String> {
        if !x.is_finite() || !y.is_finite() {
            return Err("ui-invalid-coordinate: expected finite coordinates".into());
        }
        if phase == "cancel" {
            let a = self.document.end_scrollbar_drag();
            let b = self.document.update_scrollbar_hover_at(None);
            self.mark_dirty_if(a || b);
            return Ok(None);
        }

        self.resolve();
        let viewport_scroll = self.document.viewport_scroll();
        let point = (x + viewport_scroll.x as f32, y + viewport_scroll.y as f32);
        let hit = self.document.select_popup_hit(f64::from(x), f64::from(y)).is_none().then_some(point);
        let mut changed = Vec::new();
        let consumed = match phase {
            "down" => {
                let hovered = self.document.update_scrollbar_hover_at(hit);
                let captured = hit.is_some_and(|(x, y)| self.document.begin_scrollbar_drag(x, y));
                self.mark_dirty_if(hovered || captured);
                captured
            }
            "move" if self.document.scrollbar_drag_target().is_some() => {
                let dragged = self.document.drag_scrollbar(point.0, point.1, &mut |event| {
                    changed.push(event.target.as_u64());
                });
                self.mark_dirty_if(dragged);
                true
            }
            "move" => {
                let hovered = self.document.update_scrollbar_hover_at(hit);
                self.mark_dirty_if(hovered);
                false
            }
            "up" => {
                let captured = self.document.end_scrollbar_drag();
                let hovered = self.document.update_scrollbar_hover_at(hit);
                self.mark_dirty_if(captured || hovered);
                captured
            }
            _ => return Err("ui-invalid-pointer-phase: expected down, move, up or cancel".into()),
        };
        Ok(consumed.then_some(changed))
    }
    pub fn focused(&self) -> u64 {
        self.document
            .get_focussed_node_id()
            .filter(|id| {
                self.document
                    .get_node(*id)
                    .is_some_and(|node| node.is_focussed())
            })
            .map_or(0, NodeId::as_u64)
    }
    pub fn hit(&mut self, x: f32, y: f32) -> Result<u64, String> {
        if !x.is_finite() || !y.is_finite() {
            return Err("ui-invalid-coordinate: expected finite coordinates".into());
        }
        self.resolve();
        if let Some(id) = self.document.select_popup_hit(f64::from(x), f64::from(y)) {
            return Ok(id.as_u64());
        }
        Ok(self
            .document
            .element_from_point(x, y)
            .map_or(0, NodeId::as_u64))
    }
    pub fn input_value(&self, id: u64) -> Result<String, String> {
        self.element(id)?;
        self.document
            .input_value(NodeId::from_u64(id))
            .ok_or_else(|| "ui-invalid-node: expected a value-bearing input".into())
    }
    pub fn select_options(&self, id: u64) -> Result<Vec<u64>, String> {
        self.node(id)?;
        self.document
            .select_options(NodeId::from_u64(id))
            .map(|ids| ids.into_iter().map(NodeId::as_u64).collect())
            .ok_or_else(|| "ui-invalid-node: expected select".into())
    }
    pub fn select_index(&self, id: u64) -> Result<i32, String> {
        self.node(id)?;
        self.document
            .select_index(NodeId::from_u64(id))
            .ok_or_else(|| "ui-invalid-node: expected select".into())
    }
    pub fn set_select_index(&mut self, id: u64, index: i32) -> Result<(), String> {
        self.select_index(id)?;
        self.document.set_select_index(NodeId::from_u64(id), index);
        self.mark_dirty();
        Ok(())
    }
    pub fn option_selected(&self, id: u64) -> Result<bool, String> {
        self.node(id)?;
        self.document
            .option_selected(NodeId::from_u64(id))
            .ok_or_else(|| "ui-invalid-node: expected option".into())
    }
    pub fn set_option_selected(&mut self, id: u64, selected: bool) -> Result<(), String> {
        self.option_selected(id)?;
        self.document
            .set_option_selected(NodeId::from_u64(id), selected);
        self.mark_dirty();
        Ok(())
    }
    pub fn select_key(&mut self, id: u64, key: &str) -> Result<bool, String> {
        self.select_index(id)?;
        self.resolve();
        let changed = self.document.select_key(NodeId::from_u64(id), key);
        self.mark_dirty();
        Ok(changed)
    }
    pub fn select_pointer(
        &mut self,
        id: u64,
        x: f64,
        y: f64,
        commit: bool,
    ) -> Result<bool, String> {
        self.select_index(id)?;
        if !x.is_finite() || !y.is_finite() {
            return Err("ui-invalid-pointer: expected finite coordinates".into());
        }
        self.resolve();
        let changed = self
            .document
            .select_pointer(NodeId::from_u64(id), x, y, commit);
        self.mark_dirty();
        Ok(changed)
    }
    pub fn select_close(&mut self, id: u64) -> Result<(), String> {
        self.select_index(id)?;
        self.document.select_close(NodeId::from_u64(id));
        self.mark_dirty();
        Ok(())
    }
    pub fn input_checked(&self, id: u64) -> Result<bool, String> {
        self.element(id)?;
        self.document
            .input_checked(NodeId::from_u64(id))
            .ok_or_else(|| "ui-invalid-node: expected a checkbox or radio input".into())
    }
    pub fn set_input_checked(&mut self, id: u64, checked: bool) -> Result<(), String> {
        self.input_checked(id)?;
        self.document
            .set_input_checked(NodeId::from_u64(id), checked);
        self.mark_dirty();
        Ok(())
    }
    pub fn radio_group(&self, id: u64) -> Result<Vec<u64>, String> {
        self.input_checked(id)?;
        Ok(self
            .document
            .radio_group(NodeId::from_u64(id))
            .into_iter()
            .map(NodeId::as_u64)
            .collect())
    }
    pub fn set_input_value(&mut self, id: u64, value: &str) -> Result<(), String> {
        if self.input_value(id)? == value {
            return Ok(());
        }
        self.document.set_input_value(NodeId::from_u64(id), value);
        self.mark_dirty();
        Ok(())
    }
    pub fn form_owner(&self, id: u64) -> Result<u64, String> {
        self.element(id)?;
        Ok(self
            .document
            .form_owner(NodeId::from_u64(id))
            .map_or(0, NodeId::as_u64))
    }
    pub fn reset_form(&mut self, id: u64) -> Result<(), String> {
        self.element(id)?;
        if !self.document.reset_form(NodeId::from_u64(id)) {
            return Err("ui-invalid-node: expected a form".into());
        }
        self.mark_dirty();
        Ok(())
    }
    /// Pointer defaults and painting use the same native value and thumb geometry.
    pub fn range_pointer(&mut self, id: u64, x: f64, y: f64) -> Result<(), String> {
        if !x.is_finite() || !y.is_finite() {
            return Err("ui-invalid-coordinate: expected finite coordinates".into());
        }
        let node_id = NodeId::from_u64(id);
        self.resolve();
        let point = self.document.viewport_to_local_point(node_id, x, y);
        let node = self.node(id)?;
        let constraints = node
            .element_data()
            .unwrap()
            .range_constraints()
            .ok_or("ui-invalid-node: expected a range input")?;
        let Some(point) = point else {
            return Ok(());
        };
        let (vertical, reversed) = node.range_axis();
        let layout = node.final_layout();
        let size = vello_common::kurbo::Size::new(layout.size.width.into(), layout.size.height.into());
        let (start, end) = node.range_travel(size, node.range_thumb_size(size));
        let position = if vertical { point.y } else { point.x };
        let ratio = if end > start {
            ((position - start) / (end - start)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let ratio = if reversed { 1.0 - ratio } else { ratio };
        let value = constraints.min * (1.0 - ratio) + constraints.max * ratio;
        self.set_input_value(id, &value.to_string())
    }
    pub fn range_key(&mut self, id: u64, key: &str) -> Result<(), String> {
        self.resolve();
        let node = self.element(id)?;
        let element = node.element_data().unwrap();
        let constraints = element
            .range_constraints()
            .ok_or("ui-invalid-node: expected a range input")?;
        let value = element.range_value().unwrap();
        let (_, reversed) = node.range_axis();
        let step = constraints
            .step
            .unwrap_or((constraints.max - constraints.min) / 100.0);
        let page = ((constraints.max - constraints.min) / 10.0).max(step);
        let value = match key {
            "Home" => constraints.min,
            "End" => constraints.max,
            "ArrowRight" => value + if reversed { -step } else { step },
            "ArrowLeft" => value + if reversed { step } else { -step },
            "ArrowUp" => value + step,
            "ArrowDown" => value - step,
            "PageUp" => value + page,
            "PageDown" => value - page,
            _ => return Err("ui-invalid-key: expected a range navigation key".into()),
        };
        self.set_input_value(id, &value.to_string())
    }
    /// Number button hit-testing reuses the native transformed/clipped hit path.
    pub fn number_stepper_hit(&mut self, id: u64, x: f64, y: f64) -> Result<i32, String> {
        self.element(id)?;
        self.resolve();
        let Some(hit) = self.document.hit(x as f32, y as f32) else {
            return Ok(0);
        };
        if hit.node_id != NodeId::from_u64(id) {
            return Ok(0);
        }
        if !self.document.number_stepper_visible(self.node(id)?) {
            return Ok(0);
        }
        Ok(self.document.number_stepper_part(&hit).map_or(0, |(_, step)| step))
    }
    /// User number stepping accepts step=any as a unit increment, as native browsers do.
    pub fn number_step(&mut self, id: u64, count: i32) -> Result<(), String> {
        self.resolve();
        let node = self.element(id)?;
        if !self.document.can_focus(NodeId::from_u64(id))
            || node.attr(blitz_dom::local_name!("readonly")).is_some()
        {
            return Ok(());
        }
        let mut constraints = node
            .element_data()
            .unwrap()
            .numeric_constraints()
            .ok_or("InvalidStateError: expected a numeric input")?;
        if let Some(value) = constraints.stepped_by_user(&self.input_value(id)?, count) {
            self.set_input_value(id, &value.to_string())?;
        }
        Ok(())
    }
    pub fn input_step(&mut self, id: u64, count: i32) -> Result<(), String> {
        let element = self.element(id)?.element_data().unwrap();
        let constraints = element
            .numeric_constraints()
            .ok_or("InvalidStateError: expected a numeric input")?;
        let step = constraints.step.ok_or("InvalidStateError: step is any")?;
        if let Some(value) = element.range_value() {
            self.set_input_value(id, &(value + step * f64::from(count)).to_string())
        } else if let Some(value) = constraints.stepped(&self.input_value(id)?, count) {
            self.set_input_value(id, &value.to_string())
        } else {
            Ok(())
        }
    }
    pub fn input_text(&self, id: u64) -> Result<String, String> {
        self.element(id)?;
        self.document
            .input_text(NodeId::from_u64(id))
            .ok_or_else(|| "ui-invalid-node: expected a text input".into())
    }
    pub fn set_input_text(&mut self, id: u64, value: &str) -> Result<bool, String> {
        self.element(id)?;
        self.resolve();
        let node_id = NodeId::from_u64(id);
        if !self.document.can_focus(node_id) {
            return Ok(false);
        }
        let accepted = self.document.set_input_text(node_id, value);
        self.mark_dirty_if(accepted);
        Ok(accepted)
    }
    /// Native keyboard editing and the rendered caret borrow the same editor.
    pub fn input_selection(&mut self, id: u64) -> Result<Vec<u32>, String> {
        self.element(id)?;
        self.resolve();
        let mut selection = Vec::new();
        self.document
            .with_text_input(NodeId::from_u64(id), |driver| {
                let raw = driver.editor.raw_text();
                let cursor = driver.editor.raw_selection();
                selection.extend(
                    [cursor.anchor(), cursor.focus()]
                        .map(|cursor| raw[..cursor.index()].encode_utf16().count() as u32),
                );
            });
        Ok(selection)
    }
    pub fn set_input_selection(&mut self, id: u64, anchor: u32, caret: u32) -> Result<(), String> {
        self.element(id)?;
        self.resolve();
        self.document
            .with_text_input(NodeId::from_u64(id), |mut driver| {
                let raw = driver.editor.raw_text();
                let byte_index = |units: u32| {
                    let mut position = 0;
                    for (index, scalar) in raw.char_indices() {
                        position += scalar.len_utf16() as u32;
                        if position > units {
                            return index;
                        }
                    }
                    raw.len()
                };
                let (anchor, caret) = (byte_index(anchor), byte_index(caret));
                driver.select_byte_range(anchor, caret);
            });
        self.mark_dirty();
        Ok(())
    }
    pub fn input_bad_input(&self, id: u64) -> Result<bool, String> {
        self.input_value(id)?;
        Ok(self.document.input_bad_input(NodeId::from_u64(id)))
    }
    pub fn has_detached_candidates(&self) -> bool {
        self.has_detached_candidates
    }
    /// Collect only detached subtrees with no reachable JS node wrappers. A
    /// retained descendant also retains its parents and siblings, as in DOM.
    pub fn collect_detached(&mut self, retained: &[u64]) -> Result<usize, String> {
        if !self.has_detached_candidates {
            return Ok(0);
        }
        let doc_root = self.document.root_node().id;
        let mut template_roots = std::collections::HashSet::new();
        template_roots.insert(doc_root);
        for (_, node) in self.document.tree().iter() {
            if let Some(contents) = node
                .element_data()
                .and_then(|element| element.template_contents)
            {
                template_roots.insert(contents);
            }
        }
        let mut roots = template_roots.clone();
        for &raw in retained {
            let Ok(mut node) = self.node(raw) else {
                // JS WeakRefs to nodes replaced by innerHTML/textContent may stay alive until GC.
                continue;
            };
            while let Some(parent) = node.parent.or(node.shadow_host_id()) {
                let Some(next) = self.document.get_node(parent) else {
                    break;
                };
                node = next;
            }
            roots.insert(node.id);
        }
        let mut still_detached = false;
        let mut garbage = Vec::new();
        for (id, node) in self.document.tree().iter() {
            if node.parent.is_none()
                && !template_roots.contains(&id)
                && matches!(
                    node.data,
                    NodeData::Element(_)
                        | NodeData::Text(_)
                        | NodeData::Comment { .. }
                        | NodeData::DocumentFragment(_)
                )
                && node.shadow_host_id().is_none()
            {
                if roots.contains(&id) {
                    still_detached = true;
                } else {
                    garbage.push(id);
                }
            }
        }
        let before = self.document.tree().len();
        for id in garbage {
            self.document.mutate().remove_and_drop_node(id);
        }
        self.has_detached_candidates = still_detached;
        Ok(before - self.document.tree().len())
    }
    /// Empty means unchanged. Otherwise wasm-bindgen copies the complete RGBA
    /// buffer into JS-owned bytes; no Rust pointer survives across modules.
    pub fn paint(&mut self) -> Result<Vec<u8>, String> {
        if !self.dirty {
            return Ok(vec![]);
        }
        self.resolve();
        let viewport = self.document.get_viewport();
        let width = viewport.window_size.0;
        let height = viewport.window_size.1;
        let scale = f64::from(viewport.scale());
        // Record the real paint commands before entering the legacy CPU raster.
        // Its upstream color-matrix path panics after borrowing the document;
        // report unsupported input before raster so callers can recover safely.
        let mut recorded = anyrender::recording::Scene::new();
        paint_scene(
            &mut recorded,
            &mut self.document,
            scale,
            width,
            height,
            0,
            0,
        );
        for command in &recorded.commands {
            if let anyrender::recording::RenderCommand::PushLayer(layer) = command {
                if layer.filter.as_ref().is_some_and(|filter| {
                    filter.nodes().iter().any(|node| {
                        matches!(
                            node.effect,
                            anyrender::filters::FilterEffect::ColorMatrix(_)
                        )
                    })
                }) {
                    return Err(
                        "ui-cpu-unsupported-filter: ColorMatrix requires the GPU UI renderer"
                            .into(),
                    );
                }
            }
        }
        let mut bytes = Vec::new();
        if !matches!(self.painter, Some(Painter::Cpu(_))) {
            self.painter = Some(Painter::Cpu(VelloCpuImageRenderer::new(width, height)));
        }
        let Some(Painter::Cpu(painter)) = self.painter.as_mut() else {
            unreachable!()
        };
        painter.reset();
        painter.render_to_vec(
            |scene| {
                scene.append_scene(recorded, vello_common::kurbo::Affine::IDENTITY);
            },
            &mut bytes,
        );
        self.dirty = false;
        self.layout_resolved = true;
        Ok(bytes)
    }

    /// Owns only CPU preparation bytes. The Renderer owns device, textures and submission.
    #[cfg(feature = "wasm")]
    pub fn paint_gpu(&mut self) -> Result<JsValue, String> {
        if !self.dirty {
            return Ok(JsValue::NULL);
        }
        let frame = self.prepare_gpu()?;
        let value = frame
            .serialize(&serde_wasm_bindgen::Serializer::new().serialize_missing_as_null(true))
            .map_err(|error| format!("ui-gpu-serialization: {error}"))?;
        self.dirty = false;
        self.layout_resolved = true;
        Ok(value)
    }

    pub fn add_font(&mut self, font: Vec<u8>, family_name: Option<String>) -> Result<(), String> {
        if font.is_empty() {
            return Ok(());
        }
        canvas2d::register_canvas_font(font.clone());
        let decoded = blitz_dom::decode_font_bytes(&font).into_owned();
        let _ = self.document.take_resource_errors();
        self.document
            .load_resource(blitz_dom::net::ResourceLoadResponse {
                request_id: 0,
                node_id: None,
                resolved_url: None,
                result: Ok(blitz_dom::net::Resource::Font(
                    decoded.into(),
                    blitz_dom::net::FontFaceOverrides {
                        family_name,
                        ..Default::default()
                    },
                )),
            });
        if let Some((_, msg)) = self.document.take_resource_errors().into_iter().next() {
            return Err(format!("ui-invalid-font: {msg}"));
        }
        self.mark_dirty();
        Ok(())
    }

    /// Directly binds straight RGBA8 pixel data to a `<canvas>` (or image) DOM element without
    /// PNG encoding, base64 data URLs, or CSS stylesheet re-parsing.
    pub fn set_canvas_image(
        &mut self,
        id: u64,
        width: u32,
        height: u32,
        rgba: Vec<u8>,
    ) -> Result<(), String> {
        self.set_canvas_image_arc(id, width, height, Arc::new(rgba))
    }

    pub fn viewport_width(&self) -> u32 {
        self.document.get_viewport().window_size.0
    }

    pub fn viewport_height(&self) -> u32 {
        self.document.get_viewport().window_size.1
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn layout_version(&self) -> f64 {
        self.layout_version as f64
    }

    /// Marks a `<canvas>` element as an independently composited GPU layer.
    /// Clears any inline `SpecialElementData::Image` once so Blitz keeps its CSS layout box
    /// transparent without dirtying or triggering full-document Stylo/Taffy/`vello_gpu` repaints.
    pub fn set_canvas_layer_promoted(&mut self, id: u64, promoted: bool) -> Result<(), String> {
        let node_id = NodeId::from_u64(id);
        let node = self
            .document
            .get_node_mut(node_id)
            .ok_or_else(|| "ui-stale-node: node identity is no longer live".to_owned())?;
        let element = node
            .element_data_mut()
            .ok_or_else(|| "ui-invalid-node: expected an element".to_owned())?;
        if promoted && matches!(element.special_data, SpecialElementData::Image(_)) {
            element.special_data = SpecialElementData::None;
            self.mark_dirty();
        }
        Ok(())
    }

    /// Returns the promoted layer's physical box and corner radius, followed by the
    /// physical width and height of the UI viewport that owns that box.
    pub fn element_layer_rect(&mut self, id: u64) -> Result<Vec<f64>, String> {
        self.element(id)?;
        let viewport = self.document.get_viewport();
        let scale = f64::from(viewport.scale());
        let (viewport_width, viewport_height) = viewport.window_size;
        let node_id = NodeId::from_u64(id);
        let rect_opt = match self.document.get_client_bounding_rect(node_id) {
            Some(r) => Some(r),
            None if self.dirty => {
                self.resolve();
                self.document.get_client_bounding_rect(node_id)
            }
            None => None,
        };
        let Some(rect) = rect_opt else {
            return Ok(vec![0.0, 0.0, 0.0, 0.0, 0.0, viewport_width.into(), viewport_height.into()]);
        };
        if rect.width <= 0.0 || rect.height <= 0.0 {
            return Ok(vec![0.0, 0.0, 0.0, 0.0, 0.0, viewport_width.into(), viewport_height.into()]);
        }
        // Parse resolved border-top-left-radius if present (px).
        let br_str = self
            .document
            .resolved_style_value(node_id, "border-top-left-radius");
        let br_css: f64 = br_str
            .split_whitespace()
            .next()
            .and_then(|tok| tok.strip_suffix("px").unwrap_or(tok).parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0);
        Ok(vec![
            rect.x * scale,
            rect.y * scale,
            rect.width * scale,
            rect.height * scale,
            br_css * scale,
            viewport_width.into(),
            viewport_height.into(),
        ])
    }
}

impl UiDocument {
    #[cfg(feature = "gpu-wgpu")]
    pub fn set_canvas_texture(&mut self, id: u64, texture: u32, width: u32, height: u32) -> Result<(), String> {
        let node_id = NodeId::from_u64(id);
        let node = self.document.get_node_mut(node_id)
            .ok_or("ui-stale-node: node identity is no longer live")?;
        if !node.element_data().is_some_and(|element| element.name.local == blitz_dom::local_name!("canvas")) {
            return Err("ui-invalid-node: expected a canvas element".into());
        }
        if texture != 0 && (width == 0 || height == 0 || width > u16::MAX as u32 || height > u16::MAX as u32) {
            return Err("ui-invalid-canvas-image: invalid texture dimensions".into());
        }
        let element = node.element_data_mut().ok_or("ui-invalid-node: expected a canvas element")?;
        element.special_data = if texture == 0 {
            if !matches!(element.special_data, SpecialElementData::Canvas(_)) { return Ok(()); }
            SpecialElementData::None
        } else {
            SpecialElementData::Canvas(blitz_dom::node::CanvasData {
                custom_paint_source_id: u64::from(texture),
                texture_size: Some([width, height]),
            })
        };
        self.mark_dirty();
        Ok(())
    }

    /// Zero-copy Rust-to-Rust bitmap handoff from `Canvas2D` into a Blitz DOM element.
    pub fn set_canvas_image_arc(
        &mut self,
        id: u64,
        width: u32,
        height: u32,
        rgba: Arc<Vec<u8>>,
    ) -> Result<(), String> {
        let expected = (width as usize)
            .saturating_mul(height as usize)
            .saturating_mul(4);
        if width == 0 || height == 0 || rgba.len() != expected {
            return Err("ui-invalid-canvas-image: invalid dimensions or RGBA buffer length".into());
        }
        let node_id = NodeId::from_u64(id);
        let node = self
            .document
            .get_node_mut(node_id)
            .ok_or_else(|| "ui-stale-node: node identity is no longer live".to_owned())?;
        let element = node
            .element_data_mut()
            .ok_or_else(|| "ui-invalid-node: expected an element".to_owned())?;
        element.special_data =
            SpecialElementData::Image(Box::new(ImageData::Raster(RasterImageData::new(
                width, height, rgba,
            ))));
        self.mark_dirty();
        Ok(())
    }
}

#[cfg(feature = "gpu-wgpu")]
pub use gpu::DirectGpuImages;
#[cfg(feature = "gpu-wgpu")]
pub use vello_gpu;

#[cfg(feature = "gpu-wgpu")]
impl UiDocument {
    /// Returns the most recent paint phase timing profile (`resolve_us`, `paint_scene_us`,
    /// `uploaded_image_bytes`, `image_count`, `dirty_paints`).
    pub fn last_paint_profile(&self) -> UiPaintProfile {
        self.paint_profile
    }

    #[cfg(feature = "gpu-wgpu")]
    pub fn reset_gpu_image_cache(&mut self) {
        self.gpu_image_cache.clear();
    }

    /// Resolve layout and encode the UI scene directly into `vello_gpu::Scene` for hardware GPU
    /// rasterization via `vello_gpu::Renderer` (zero CPU pixel rasterization).
    #[cfg(feature = "gpu-wgpu")]
    pub fn paint_vello_gpu(
        &mut self,
        scene: &mut vello_gpu::Scene,
        resources: &mut vello_gpu::Resources,
        backdrop: bool,
    ) -> Result<Option<gpu::DirectGpuImages>, String> {
        if !self.dirty {
            return Ok(None);
        }
        let t0 = std::time::Instant::now();
        self.resolve();
        let resolve_us = t0.elapsed().as_micros() as u64;
        let t1 = std::time::Instant::now();
        let viewport = self.document.get_viewport();
        let (width, height) = viewport.window_size;
        let scale = f64::from(viewport.scale());
        let mut painter =
            gpu::DirectGpuPainter::new(scene, resources, &mut self.gpu_image_cache, width, height, backdrop);
        paint_scene(&mut painter, &mut self.document, scale, width, height, 0, 0);
        let images = painter.finish();
        let paint_scene_us = t1.elapsed().as_micros() as u64;
        let uploaded_image_bytes: u64 = images.bitmaps.iter().map(|im| im.rgba.len() as u64).sum();
        self.paint_profile = UiPaintProfile {
            resolve_us,
            paint_scene_us,
            uploaded_image_bytes,
            image_count: (images.bitmaps.len() + images.canvas_textures.len()) as u32,
            dirty_paints: self.paint_profile.dirty_paints.saturating_add(1),
        };
        self.dirty = false;
        self.layout_resolved = true;
        Ok(Some(images))
    }
}

#[cfg(any(feature = "wasm", test))]
impl UiDocument {
    fn prepare_gpu(&mut self) -> Result<vello_gpu::portable::Frame, String> {
        self.resolve();
        let viewport = self.document.get_viewport();
        let (width, height) = viewport.window_size;
        let scale = f64::from(viewport.scale());
        if !matches!(self.painter, Some(Painter::Gpu(_))) {
            self.painter = Some(Painter::Gpu(gpu::GpuPainter::new(width, height)?));
        }
        let Some(Painter::Gpu(painter)) = self.painter.as_mut() else {
            unreachable!()
        };
        painter.begin(width, height);
        paint_scene(painter, &mut self.document, scale, width, height, 0, 0);
        painter.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn doc(html: &str) -> UiDocument {
        UiDocument::new(html, 100, 100, 1.0, vec![]).unwrap()
    }
    fn find(doc: &UiDocument, selector: &str) -> u64 {
        doc.query(doc.root(), selector).unwrap()[0]
    }

    #[test]
    fn dynamically_created_svg_repaints_after_path_changes_and_removal() {
        const SVG: &str = "http://www.w3.org/2000/svg";
        let mut doc = doc("<style>body{margin:0}</style><main></main>");
        let main = find(&doc, "main");
        let svg = doc.create_element_ns(Some(SVG.into()), "svg").unwrap();
        let path = doc.create_element_ns(Some(SVG.into()), "path").unwrap();
        assert_eq!(doc.namespace_uri(svg).unwrap().as_deref(), Some(SVG));
        doc.set_attribute(svg, "width", Some("80".into())).unwrap();
        doc.set_attribute(svg, "height", Some("80".into())).unwrap();
        doc.set_attribute(svg, "viewBox", Some("0 0 8 8".into())).unwrap();
        assert_eq!(doc.attribute(svg, "viewBox").unwrap().as_deref(), Some("0 0 8 8"));
        doc.set_attribute(path, "fill", Some("#f00".into())).unwrap();
        doc.set_attribute(path, "d", Some("M1 1H3V3H1Z".into())).unwrap();
        doc.insert(svg, path, 0).unwrap();
        doc.insert(main, svg, 0).unwrap();

        let sample = (20 * 100 + 20) * 4;
        let paint = doc.paint().unwrap();
        assert_eq!(&paint[sample..sample + 4], &[255, 0, 0, 255]);

        doc.set_attribute(path, "d", Some("M5 5H7V7H5Z".into())).unwrap();
        let moved = (60 * 100 + 60) * 4;
        let moved_paint = doc.paint().unwrap();
        assert_eq!(moved_paint[sample + 3], 0);
        assert_eq!(&moved_paint[moved..moved + 4], &[255, 0, 0, 255]);

        doc.remove(path).unwrap();
        assert_eq!(doc.paint().unwrap()[moved + 3], 0);
    }

    #[test]
    fn resolved_cursor_follows_hover_inheritance_and_style_changes() {
        let mut doc = doc(
            "<style>button:hover { cursor: pointer }</style><button><span>Start</span></button>",
        );
        let span = find(&doc, "span");
        assert_eq!(doc.resolved_cursor(), Some(CursorIcon::Default));

        doc.set_hover(span).unwrap();
        doc.resolve();
        assert_eq!(doc.resolved_cursor(), Some(CursorIcon::Pointer));

        let button = find(&doc, "button");
        doc.set_attribute(button, "style", Some("cursor: none".into()))
            .unwrap();
        doc.resolve();
        assert_eq!(doc.resolved_cursor(), None);

        doc.set_hover(0).unwrap();
        doc.resolve();
        assert_eq!(doc.resolved_cursor(), Some(CursorIcon::Default));
    }

    #[test]
    fn input_inline_client_metrics_exclude_padding_without_resizing_controls() {
        let mut doc = doc(
            "<style>input,textarea,div{box-sizing:content-box;width:76px;height:20px;padding:5px;border:1px solid}div{overflow:auto}</style><input type=number value=2.4><textarea></textarea><div></div>",
        );
        let input = find(&doc, "input");
        let metrics = doc.scroll_metrics(input).unwrap();
        assert_eq!(metrics[4], 76.0);
        assert_eq!(metrics[2], 76.0);
        assert_eq!(metrics[5], 30.0);
        assert_eq!(metrics[6], 6.0);
        assert_eq!(metrics[7], 1.0);
        assert_eq!(doc.rect(input).unwrap()[2], 88.0);
        for selector in ["textarea", "div"] {
            let element = find(&doc, selector);
            let metrics = doc.scroll_metrics(element).unwrap();
            assert_eq!(metrics[4], 86.0);
            assert_eq!(metrics[2], 86.0);
        }
    }

    #[test]
    fn input_programmatic_scroll_moves_the_existing_editor_and_clamps_after_shrink() {
        let mut doc = UiDocument::new(
            "<style>input{box-sizing:content-box;width:80px;height:20px;padding:7px 11px;border:2px solid}</style><input>",
            240, 100, 1.0,
            include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec(),
        ).unwrap();
        let input = find(&doc, "input");
        doc.set_input_value(input, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
            .unwrap();
        let before = doc.scroll_metrics(input).unwrap();
        assert!(before[2] > before[4] + 80.0);
        doc.scroll_to(input, 10000.0, 10000.0).unwrap();
        let end = doc.scroll_metrics(input).unwrap();
        assert!((end[0] - (end[2] - end[4])).abs() < 0.01);
        assert_eq!(end[1], 0.0);
        assert_eq!(
            f64::from(
                doc.node(input)
                    .unwrap()
                    .element_data()
                    .unwrap()
                    .text_input_data()
                    .unwrap()
                    .scroll_offset
            ),
            end[0]
        );
        assert_eq!(doc.node(input).unwrap().scroll_offset().x, 0.0);
        doc.set_input_value(input, "short").unwrap();
        assert_eq!(doc.scroll_metrics(input).unwrap()[0], 0.0);
    }

    #[test]
    fn scripting_capability_drives_parsing_serialization_and_ua_after_device_rebuild() {
        let mut doc = doc("<noscript><b>Fallback &amp; value</b></noscript>");
        let fallback = find(&doc, "noscript");
        assert!(doc.query(fallback, "b").unwrap().is_empty());
        assert_eq!(
            doc.text_content(fallback).unwrap(),
            "<b>Fallback &amp; value</b>"
        );
        assert_eq!(
            doc.inner_html(fallback).unwrap(),
            "<b>Fallback &amp; value</b>"
        );
        assert_eq!(doc.computed_style(fallback, "display").unwrap(), "none");
        doc.set_inner_html(fallback, "<i>Replacement &lt; text</i>")
            .unwrap();
        assert!(doc.query(fallback, "i").unwrap().is_empty());
        assert_eq!(
            doc.inner_html(fallback).unwrap(),
            "<i>Replacement &lt; text</i>"
        );
        doc.set_viewport(140, 120, 1.0).unwrap();
        assert_eq!(doc.computed_style(fallback, "display").unwrap(), "none");
        assert_eq!(doc.rect(fallback).unwrap(), vec![0.0; 4]);
    }

    #[test]
    fn viewport_units_keep_precision_inside_css_math() {
        let mut doc = doc(
            "<style>:root { --unit: min(calc(100vw / 3840), calc(100vh / 2160)); }
             #target { width: calc(2284 * var(--unit)); height: calc(270 * var(--unit)); }</style>
             <div id='target'></div>",
        );
        let target = find(&doc, "#target");
        doc.set_viewport(2560, 1440, 2.0).unwrap();
        let [_, _, width, height] = <[f64; 4]>::try_from(doc.rect(target).unwrap()).unwrap();
        assert!((width - 2284.0 / 3.0).abs() < 0.6, "{width}");
        assert!((height - 90.0).abs() < 0.6, "{height}");
        doc.set_viewport(1600, 900, 1.25).unwrap();
        assert!((doc.rect(target).unwrap()[2] - width).abs() < 0.6);
        doc.set_viewport(2000, 1440, 2.0).unwrap();
        let resized = doc.rect(target).unwrap();
        assert!((resized[2] - 2284.0 * 1000.0 / 3840.0).abs() < 0.6);
        assert!((resized[3] - 270.0 * 1000.0 / 3840.0).abs() < 0.6);
    }

    #[test]
    fn noscript_template_owner_survives_detachment_clone_and_adoption() {
        let mut doc = doc("<template><noscript><b>Initial &amp; value</b></noscript></template>");
        let template = find(&doc, "template");
        let content = doc.template_content(template).unwrap();
        let fallback = doc.query(content, "noscript").unwrap()[0];
        assert_eq!(
            doc.text_content(fallback).unwrap(),
            "<b>Initial &amp; value</b>"
        );
        assert_eq!(
            doc.inner_html(fallback).unwrap(),
            "&lt;b&gt;Initial &amp;amp; value&lt;/b&gt;"
        );
        doc.set_inner_html(fallback, "<i>Inert &amp; value</i>")
            .unwrap();
        assert_eq!(doc.text_content(fallback).unwrap(), "Inert & value");
        doc.set_text_content(fallback, "<b>Text & value</b>")
            .unwrap();
        doc.remove(fallback).unwrap();
        let clone = doc.clone_node(fallback, true).unwrap();
        assert_eq!(
            doc.inner_html(clone).unwrap(),
            "&lt;b&gt;Text &amp; value&lt;/b&gt;"
        );
        doc.insert(find(&doc, "body"), fallback, 0).unwrap();
        assert_eq!(doc.inner_html(fallback).unwrap(), "<b>Text & value</b>");
        doc.set_inner_html(fallback, "<i>Active &amp; value</i>")
            .unwrap();
        assert_eq!(
            doc.text_content(fallback).unwrap(),
            "<i>Active &amp; value</i>"
        );
        doc.insert(content, fallback, 0).unwrap();
        assert_eq!(
            doc.inner_html(fallback).unwrap(),
            "&lt;i&gt;Active &amp;amp; value&lt;/i&gt;"
        );
        let host = doc.create_element("div").unwrap();
        let shadow = doc.attach_shadow(host).unwrap();
        doc.set_inner_html(shadow, "<noscript><b>Shadow</b></noscript>")
            .unwrap();
        let shadow_fallback = doc.query(shadow, "noscript").unwrap()[0];
        doc.insert(content, host, 0).unwrap();
        assert_eq!(
            doc.inner_html(shadow_fallback).unwrap(),
            "&lt;b&gt;Shadow&lt;/b&gt;"
        );
        doc.insert(find(&doc, "body"), host, 0).unwrap();
        assert_eq!(doc.inner_html(shadow_fallback).unwrap(), "<b>Shadow</b>");
    }

    #[test]
    fn button_input_values_keep_the_attribute_and_existing_label_synchronized() {
        for kind in ["button", "submit", "reset"] {
            let mut doc = UiDocument::new(
                &format!("<form><input type={kind} value=Generate></form>"),
                300,
                200,
                1.0,
                Vec::new(),
            )
            .unwrap();
            let id = find(&doc, "input");
            let native_id = NodeId::from_u64(id);
            assert_eq!(doc.input_value(id).unwrap(), "Generate");
            let label = doc.document.get_node(native_id).unwrap().children[0];
            for value in ["Apply", "Retry", "", "Generate again"] {
                doc.set_input_value(id, value).unwrap();
                assert_eq!(doc.input_value(id).unwrap(), value);
                let node = doc.document.get_node(native_id).unwrap();
                assert_eq!(node.children, vec![label]);
                assert_eq!(node.text_content(), value);
            }
            doc.set_attribute(id, "value".into(), Some("From attribute".into()))
                .unwrap();
            assert_eq!(doc.input_value(id).unwrap(), "From attribute");
            assert_eq!(
                doc.document.get_node(native_id).unwrap().text_content(),
                "From attribute"
            );
            doc.set_attribute(id, "value".into(), None).unwrap();
            assert_eq!(doc.input_value(id).unwrap(), "");
            assert_eq!(
                doc.document.get_node(native_id).unwrap().text_content(),
                match kind {
                    "submit" => "Submit",
                    "reset" => "Reset",
                    _ => "",
                }
            );
        }
    }

    #[test]
    fn scripting_media_queries_and_disabled_document_keep_distinct_native_semantics() {
        for enabled in [false, true] {
            let mut document = HtmlDocument::from_html(
                "<style>p{width:1px;height:1px}@media(scripting){p{width:2px}}@media(scripting:enabled){p{height:2px}}@media(scripting:none){p{width:3px;height:3px}}@media(scripting:initial-only){p{width:4px}}</style><p></p><noscript><b>Fallback &amp; value</b></noscript>",
                DocumentConfig {
                    scripting_enabled: enabled,
                    html_parser_provider: Some(Arc::new(blitz_html::HtmlProvider)),
                    ..Default::default()
                },
            );
            document.resolve(0.0);
            let p = document.query_selector("p").unwrap().unwrap();
            let fallback = document.query_selector("noscript").unwrap().unwrap();
            assert_eq!(
                document.resolved_style_value(p, "width"),
                if enabled { "2px" } else { "3px" }
            );
            assert_eq!(
                document.resolved_style_value(p, "height"),
                if enabled { "2px" } else { "3px" }
            );
            assert_eq!(document.query_selector("b").unwrap().is_none(), enabled);
            assert_eq!(
                document.resolved_style_value(fallback, "display"),
                if enabled { "none" } else { "inline" }
            );
            document
                .mutate()
                .set_inner_html(fallback, "<i>Replacement &amp; value</i>");
            assert_eq!(document.query_selector("i").unwrap().is_none(), enabled);
            let inner = document.get_node(fallback).unwrap().children[0];
            assert_eq!(
                document.get_node(inner).unwrap().outer_html(),
                "<i>Replacement &amp; value</i>"
            );
        }
    }
    #[test]
    fn native_text_defaults_survive_control_type_changes_without_poisoning() {
        let mut doc = doc("<input type=number value=0.35>");
        let field = find(&doc, "input");
        assert!(doc.set_input_text(field, "0.8").unwrap());
        doc.set_attribute(field, "type", Some("checkbox".into()))
            .unwrap();
        assert_eq!(doc.input_value(field).unwrap(), "0.8");
        assert_eq!(
            doc.attribute(field, "value").unwrap().as_deref(),
            Some("0.8")
        );
        assert!(!doc.set_input_text(field, "retired").unwrap());
        assert!(
            !doc.document
                .set_input_text(NodeId::from_u64(field), "retired")
        );
        doc.set_attribute(field, "type", None).unwrap();
        assert_eq!(doc.input_value(field).unwrap(), "0.8");
        doc.set_attribute(field, "value", Some("0.9".into()))
            .unwrap();
        assert_eq!(doc.input_value(field).unwrap(), "0.9");
        doc.paint().unwrap();
    }

    #[test]
    fn checked_state_defaults_and_radio_groups_have_native_ownership() {
        let mut doc = doc(
            "<form id=a><input id=c type=checkbox checked><input id=r1 type=radio name=x checked><input id=r2 type=radio name=x><input id=peer type=checkbox name=x checked></form><form id=b><input id=other type=radio name=x checked></form><div></div>",
        );
        let checkbox = find(&doc, "#c");
        assert!(doc.input_checked(checkbox).unwrap());
        assert_eq!(doc.input_value(checkbox).unwrap(), "on");
        doc.set_attribute(checkbox, "checked", None).unwrap();
        assert!(!doc.input_checked(checkbox).unwrap());
        doc.set_input_checked(checkbox, true).unwrap();
        doc.set_attribute(checkbox, "checked", Some("false".into()))
            .unwrap();
        doc.set_attribute(checkbox, "checked", None).unwrap();
        assert!(doc.input_checked(checkbox).unwrap());
        assert!(doc.matches(checkbox, ":checked").unwrap());
        let shadow = doc.attach_shadow(find(&doc, "div")).unwrap();
        doc.set_inner_html(shadow, "<input type=radio name=x checked>")
            .unwrap();
        let shadow_radio = doc.query(shadow, "input").unwrap()[0];
        let radio = find(&doc, "#r2");
        doc.set_input_checked(radio, true).unwrap();
        assert!(!doc.input_checked(find(&doc, "#r1")).unwrap());
        assert!(doc.input_checked(find(&doc, "#peer")).unwrap());
        assert!(doc.input_checked(find(&doc, "#other")).unwrap());
        assert!(doc.input_checked(shadow_radio).unwrap());
        assert_eq!(doc.radio_group(radio).unwrap().len(), 2);
        doc.set_attribute(radio, "form", Some("b".into())).unwrap();
        assert!(!doc.input_checked(find(&doc, "#other")).unwrap());
        assert!(doc.input_checked(shadow_radio).unwrap());
    }

    #[test]
    fn transformed_range_client_rects_hit_the_same_painted_control() {
        let mut doc = doc(
            "<style>body{margin:0}section{position:absolute;left:50px;top:50px;width:80px;height:40px;transform:translate(-50%,-50%)}input{position:absolute;left:0;top:0;margin:0;width:80px;height:16px}</style><section><input type=range value=0></section>",
        );
        let input = find(&doc, "input");
        assert_eq!(doc.rect(input).unwrap(), vec![10.0, 30.0, 80.0, 16.0]);
        assert_eq!(doc.hit(18.0, 38.0).unwrap(), input);
        doc.range_pointer(input, 82.0, 38.0).unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "100");
    }

    #[test]
    fn white_label_checkbox_keeps_checked_fill_and_tick_visible_at_its_position() {
        let mut doc = doc(
            "<style>body{margin:0;color:white}input{position:absolute;left:40px;top:30px;margin:0;width:20px;height:20px;border:0;padding:0}</style><input type=checkbox checked>",
        );
        let input = find(&doc, "input");
        let checked = doc.paint().unwrap();
        let pixel = |bytes: &[u8], x: usize, y: usize| {
            let i = (y * 100 + x) * 4;
            [bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]
        };
        let fill = pixel(&checked, 50, 34);
        assert!(fill[0] < 30 && fill[2] > 200 && fill[3] > 200);
        let tick = pixel(&checked, 46, 42);
        assert!(tick[0] > 200 && tick[1] > 200 && tick[2] > 200);
        doc.set_input_checked(input, false).unwrap();
        let unchecked = doc.paint().unwrap();
        assert_eq!(pixel(&unchecked, 50, 34), [255, 255, 255, 255]);
    }

    #[test]
    fn select_cached_text_and_popup_follow_device_scale_transitions() {
        let html = "<style>body{margin:0;background:#123}select{position:absolute;left:12px;top:12px;font:13px sans-serif;width:140px}</style><select><option>One</option><option disabled>Unavailable</option><option>Three</option></select>";
        let create = |scale: u32| {
            UiDocument::new(
            html, 200 * scale, 160 * scale, scale as f32,
            include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec(),
        ).unwrap()
        };
        let mut resized = create(1);
        let select = find(&resized, "select");
        resized.paint().unwrap();
        for scale in [2, 3, 1] {
            resized
                .set_viewport(200 * scale, 160 * scale, scale as f32)
                .unwrap();
            let mut fresh = create(scale);
            let fresh_select = find(&fresh, "select");
            assert_eq!(
                resized.rect(select).unwrap(),
                fresh.rect(fresh_select).unwrap()
            );
            assert!(
                resized.paint().unwrap() == fresh.paint().unwrap(),
                "select glyph pixels after a DPR{scale} transition must equal a fresh document"
            );
            resized.select_key(select, " ").unwrap();
            fresh.select_key(fresh_select, " ").unwrap();
            resized.select_key(select, "ArrowDown").unwrap();
            fresh.select_key(fresh_select, "ArrowDown").unwrap();
            let preview = resized.paint().unwrap();
            assert!(
                preview == fresh.paint().unwrap(),
                "open select popup must use the current DPR{scale} text layouts"
            );
            assert_eq!(resized.input_value(select).unwrap(), "One");
            fresh.select_key(fresh_select, "Enter").unwrap();
            let committed = fresh.paint().unwrap();
            let rect = fresh.rect(fresh_select).unwrap();
            // Compare the field interior; the popup has its own adjoining border.
            for y in ((rect[1] + 1.0) * f64::from(scale)) as usize
                ..((rect[1] + rect[3] - 1.0) * f64::from(scale)) as usize
            {
                let start =
                    (y * 200 * scale as usize + ((rect[0] + 1.0) * f64::from(scale)) as usize) * 4;
                let end = start + ((rect[2] - 2.0) * f64::from(scale)) as usize * 4;
                assert!(
                    preview[start..end] == committed[start..end],
                    "the open control previews the highlighted label before its value commits (DPR{scale}, row {y})"
                );
            }
            resized.select_key(select, "Escape").unwrap();
            assert_eq!(resized.input_value(select).unwrap(), "Three");
            resized.select_key(select, "Home").unwrap();
            resized.paint().unwrap();
        }
    }

    #[test]
    fn select_defaults_values_and_native_popup_commit_share_option_state() {
        let mut doc = doc(
            "<style>body{margin:0}select{position:absolute;left:10px;top:10px;width:60px;height:20px}</style><select><option value=a>Alpha</option><option value=b selected>Beta</option><option value=c disabled>Gamma</option></select>",
        );
        let select = find(&doc, "select");
        let options = doc.select_options(select).unwrap();
        assert_eq!(doc.select_index(select).unwrap(), 1);
        assert_eq!(doc.input_value(select).unwrap(), "b");
        assert!(doc.option_selected(options[1]).unwrap());
        doc.set_input_value(select, "a").unwrap();
        assert_eq!(doc.select_index(select).unwrap(), 0);
        doc.set_attribute(options[0], "selected", None).unwrap();
        assert_eq!(doc.input_value(select).unwrap(), "a");
        doc.set_input_value(select, "missing").unwrap();
        assert_eq!(doc.select_index(select).unwrap(), -1);
        doc.set_select_index(select, 1).unwrap();
        assert!(doc.select_key(select, "Home").unwrap());
        assert_eq!(doc.input_value(select).unwrap(), "a");
        assert!(doc.select_key(select, "ArrowDown").unwrap());
        assert!(!doc.select_key(select, "ArrowDown").unwrap());
        assert_eq!(doc.input_value(select).unwrap(), "b");
        doc.paint().unwrap();
        // The first activation opens the popup, even when its rows will cover the control.
        assert!(!doc.select_pointer(select, 20.0, 20.0, true).unwrap());
        assert_eq!(doc.input_value(select).unwrap(), "b");
        let popup = doc
            .document
            .select_popup_rect(NodeId::from_u64(select))
            .unwrap();
        assert_eq!(
            doc.hit((popup[0] + 4.0) as f32, (popup[1] + 4.0) as f32)
                .unwrap(),
            select
        );
        assert!(
            doc.select_pointer(select, popup[0] + 4.0, popup[1] + 4.0, true)
                .unwrap()
        );
        assert_eq!(doc.input_value(select).unwrap(), "a");
        assert!(
            doc.document
                .select_popup_rect(NodeId::from_u64(select))
                .is_none()
        );
        let clone = doc.clone_node(select, true).unwrap();
        assert_eq!(doc.input_value(clone).unwrap(), "a");
        doc.set_option_selected(options[1], true).unwrap();
        assert_eq!(doc.input_value(select).unwrap(), "b");
    }

    #[test]
    fn range_value_mutations_and_pointer_defaults_move_native_thumb_pixels() {
        let mut doc = doc(
            "<style>body{margin:0}input{position:absolute;left:0;top:0;margin:0;width:100px;height:16px}</style><input type=range min=0 max=100 value=0>",
        );
        let input = find(&doc, "input");
        assert_eq!(doc.input_value(input).unwrap(), "0");
        let first = doc.paint().unwrap();
        doc.range_pointer(input, 92.0, 8.0).unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "100");
        let last = doc.paint().unwrap();
        let blue = |bytes: &[u8], x: usize, y: usize| {
            let i = (y * 100 + x) * 4;
            bytes[i + 2] > 200 && bytes[i] < 30 && bytes[i + 3] > 200
        };
        assert!(blue(&first, 8, 2));
        assert!(!blue(&first, 92, 2));
        assert!(blue(&last, 92, 2));
        assert!(!blue(&last, 8, 2));
        doc.set_attribute(input, "value", Some("23".into()))
            .unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "100");
        doc.set_attribute(input, "max", Some("1".into())).unwrap();
        doc.set_attribute(input, "step", Some("0.2".into()))
            .unwrap();
        doc.set_input_value(input, ".3").unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "0.4");
        doc.range_key(input, "ArrowRight").unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "0.6");
        let cloned = doc.clone_node(input, true).unwrap();
        assert_eq!(doc.input_value(cloned).unwrap(), "0.6");
        doc.set_attribute(input, "step", Some("any".into()))
            .unwrap();
        assert!(
            doc.input_step(input, 1)
                .unwrap_err()
                .contains("InvalidStateError")
        );
    }

    #[test]
    fn shadow_cascade_and_layout_preserve_light_tree_boundaries() {
        let mut doc = doc(
            "<style>body{margin:0}span{display:block;width:90px;height:10px;background:red}</style><section></section><aside></aside><span>outside</span>",
        );
        let host = find(&doc, "section");
        let shadow = doc.attach_shadow(host).unwrap();
        doc.set_inner_html(shadow, "<style>:host{display:block;width:60px}span{display:block;width:20px;height:10px;background:blue}:host(.wide) span{width:40px}</style><span>inside</span>").unwrap();
        let second = doc.attach_shadow(find(&doc, "aside")).unwrap();
        doc.set_inner_html(second, "<style>:host{display:block}span{display:block;width:30px;height:10px;background:green}</style><span>other</span>").unwrap();
        let child = doc.query(shadow, "span").unwrap()[0];
        let other = doc.query(second, "span").unwrap()[0];
        assert_eq!(doc.query(doc.root(), "span").unwrap().len(), 1);
        assert_eq!(doc.parent(child).unwrap(), shadow);
        assert_eq!(doc.parent(shadow).unwrap(), 0);
        assert_eq!(doc.rect(child).unwrap()[2], 20.0);
        assert_eq!(doc.rect(other).unwrap()[2], 30.0);
        assert_eq!(doc.rect(find(&doc, "span")).unwrap()[2], 90.0);
        doc.set_attribute(host, "class", Some("wide".into()))
            .unwrap();
        assert_eq!(doc.rect(child).unwrap()[2], 40.0);
        let pixels = doc.paint().unwrap();
        assert_eq!(&pixels[4 * 505..4 * 505 + 4], &[0, 0, 255, 255]);
        doc.remove(host).unwrap();
        doc.insert(find(&doc, "body"), host, 0).unwrap();
        assert_eq!(doc.rect(child).unwrap()[2], 40.0);
        let extra = doc.create_element("span").unwrap();
        doc.insert(shadow, extra, 0).unwrap();
        assert_eq!(doc.rect(extra).unwrap()[2], 40.0);
        doc.set_text_content(
            doc.query(shadow, "style").unwrap()[0],
            "span{display:block;width:55px;height:10px}",
        )
        .unwrap();
        assert_eq!(doc.rect(extra).unwrap()[2], 55.0);
    }

    #[test]
    fn shadow_host_inheritance_paint_and_hit_testing_share_the_flat_tree() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0}</style><section style='position:absolute;inset:0;pointer-events:none'></section>",
            100, 100, 1.0, include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec(),
        ).unwrap();
        let host = find(&doc, "section");
        let shadow = doc.attach_shadow(host).unwrap();
        doc.set_inner_html(shadow, "<style>:host{display:block;color:white;background:#102334;font:20px sans-serif}button{pointer-events:auto;width:80px;height:30px}</style><div style='pointer-events:none'><span>Title</span><button>Go</button></div>").unwrap();
        let text = doc.query(shadow, "span").unwrap()[0];
        let button = doc.query(shadow, "button").unwrap()[0];
        assert_eq!(
            doc.computed_style(host, "color").unwrap(),
            "rgb(255, 255, 255)"
        );
        assert_eq!(
            doc.computed_style(text, "color").unwrap(),
            "rgb(255, 255, 255)"
        );
        let rect = doc.rect(button).unwrap();
        assert_eq!(
            doc.hit(
                (rect[0] + rect[2] / 2.0) as f32,
                (rect[1] + rect[3] / 2.0) as f32
            )
            .unwrap(),
            button
        );
        let rect = doc.rect(text).unwrap();
        let pixels = doc.paint().unwrap();
        let white = (rect[1].ceil() as usize..(rect[1] + rect[3]).floor() as usize)
            .flat_map(|y| {
                (rect[0].ceil() as usize..(rect[0] + rect[2]).floor() as usize)
                    .map(move |x| 4 * (y * 100 + x))
            })
            .filter(|&i| pixels[i] > 220 && pixels[i + 1] > 220 && pixels[i + 2] > 220)
            .count();
        assert!(
            white > 30,
            "inherited light text must be visible on the dark host"
        );
    }

    #[test]
    fn prepared_font_renders_system_ui_controls_and_current_numbers() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0}button,input{position:absolute;left:0;width:100px;height:40px;padding:0;border:0;background:white;color:black;font-size:20px}button{top:0}input{top:50px}</style><button>Go</button><input type=number value=3.25>",
            100, 100, 1.0,
            include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec(),
        ).unwrap();
        let pixels = doc.paint().unwrap();
        let ink = |top: usize| {
            (top..top + 40)
                .flat_map(|y| (0..100).map(move |x| 4 * (y * 100 + x)))
                .filter(|&i| {
                    pixels[i] < 80
                        && pixels[i + 1] < 80
                        && pixels[i + 2] < 80
                        && pixels[i + 3] > 200
                })
                .count()
        };
        assert!(ink(0) > 30, "button system-ui glyphs must be visible");
        assert!(ink(50) > 30, "input current number glyphs must be visible");
        doc.set_input_value(find(&doc, "input"), "9.75").unwrap();
        let changed = doc.paint().unwrap();
        assert_ne!(pixels[4 * 5000..4 * 9000], changed[4 * 5000..4 * 9000]);
    }

    #[test]
    fn number_input_has_intrinsic_line_height_without_explicit_height() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0}input{width:80px;padding:8px;border:0;background:white;color:black;font-size:20px}</style><input type=number value=3.25>",
            100, 100, 1.0, include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec(),
        ).unwrap();
        let input = find(&doc, "input");
        assert!(
            doc.rect(input).unwrap()[3] >= 36.0,
            "number input must reserve a text line plus padding"
        );
        let pixels = doc.paint().unwrap();
        assert!(
            pixels
                .chunks_exact(4)
                .filter(|p| p[0] < 80 && p[1] < 80 && p[2] < 80 && p[3] > 200)
                .count()
                > 30
        );
    }

    #[test]
    fn persistent_grid_mutation_flushes_on_read_and_paint_is_cached() {
        let mut doc = doc(
            "<style>body{margin:0;display:grid;grid-template-columns:1fr 1fr;height:100px}section{background:red}aside{background:blue}</style><section></section><aside></aside>",
        );
        let section = find(&doc, "section");
        let aside = find(&doc, "aside");
        assert_eq!(doc.rect(section).unwrap(), vec![0.0, 0.0, 50.0, 100.0]);
        let before = doc.paint().unwrap();
        assert_eq!(&before[4 * 2525..4 * 2525 + 4], &[255, 0, 0, 255]);
        assert!(doc.paint().unwrap().is_empty());
        doc.set_style(find(&doc, "body"), "grid-template-columns", "3fr 1fr", "")
            .unwrap();
        assert_eq!(doc.rect(aside).unwrap(), vec![75.0, 0.0, 25.0, 100.0]);
        assert_eq!(find(&doc, "section"), section);
        assert_eq!(doc.paint().unwrap().len(), before.len());
    }

    #[test]
    fn inner_html_detaches_referenced_nodes_without_destroying_identity() {
        let mut doc = doc("<section><span>original</span></section>");
        let section = find(&doc, "section");
        let original = find(&doc, "span");
        doc.set_inner_html(section, "<b>replacement</b>").unwrap();
        assert_eq!(doc.text_content(original).unwrap(), "original");
        assert_eq!(doc.parent(original).unwrap(), 0);
        doc.insert(section, original, 0).unwrap();
        assert_eq!(doc.text_content(section).unwrap(), "replacementoriginal");
    }

    #[test]
    fn mutations_reject_cycles_and_stale_ids_before_changing_tree() {
        let mut doc = doc("<section><span></span></section>");
        let section = find(&doc, "section");
        let span = find(&doc, "span");
        assert!(
            doc.insert(span, section, 0)
                .unwrap_err()
                .starts_with("HierarchyRequestError")
        );
        assert_eq!(doc.parent(span).unwrap(), section);
        assert!(
            doc.remove(u64::MAX)
                .unwrap_err()
                .starts_with("ui-stale-node")
        );
        doc.remove(span).unwrap();
        doc.set_text_content(span, "reused").unwrap();
        doc.insert(section, span, 0).unwrap();
        assert_eq!(doc.text_content(section).unwrap(), "reused");
    }

    #[test]
    fn dynamic_input_and_detached_collection_keep_core_authority() {
        let mut doc = doc("<section></section>");
        let input = doc.create_element("input").unwrap();
        doc.set_attribute(input, "type", Some("number".into()))
            .unwrap();
        doc.set_input_value(input, "3.25").unwrap();
        doc.set_attribute(input, "value", Some("5".into())).unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "3.25");
        assert_eq!(doc.collect_detached(&[input]).unwrap(), 0);
        assert_eq!(doc.collect_detached(&[]).unwrap(), 1);
        assert!(
            doc.input_value(input)
                .unwrap_err()
                .starts_with("ui-stale-node")
        );
        let next = doc.create_element("input").unwrap();
        assert_ne!(input, next);
    }

    #[test]
    fn text_shadow_paints_inherited_offsets_blur_and_front_to_back_order() {
        let font = include_bytes!(
            "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
        )
        .to_vec();
        let mut doc = UiDocument::new("<style>body{margin:0;color:white;font:24px sans-serif}div{position:absolute;left:5px;top:5px;text-shadow:30px 0 red,30px 0 blue,60px 0 6px lime}</style><div><span>I</span></div>",100,60,1.0,font).unwrap();
        let pixels = doc.paint().unwrap();
        let red = pixels
            .chunks_exact(4)
            .filter(|p| p[0] > 180 && p[1] < 20 && p[2] < 20 && p[3] > 180)
            .count();
        let green_fringe = pixels
            .chunks_exact(4)
            .filter(|p| p[1] > 1 && p[0] == 0 && p[2] == 0 && p[3] < 160)
            .count();
        let red_columns: std::collections::HashSet<_> = pixels
            .chunks_exact(4)
            .enumerate()
            .filter(|(_, p)| p[0] > 1 && p[1] == 0 && p[2] == 0)
            .map(|(i, _)| i % 100)
            .collect();
        let green_columns: std::collections::HashSet<_> = pixels
            .chunks_exact(4)
            .enumerate()
            .filter(|(_, p)| p[1] > 1 && p[0] == 0 && p[2] == 0)
            .map(|(i, _)| i % 100)
            .collect();
        assert!(
            red > 15,
            "first listed inherited shadow must cover the blue shadow: {red}"
        );
        assert!(
            green_fringe > 30,
            "blur must create a soft shadow fringe: {green_fringe}"
        );
        assert!(
            green_columns.len() > red_columns.len() + 4,
            "blur must spread beyond the crisp glyph: {} vs {}",
            green_columns.len(),
            red_columns.len()
        );
    }

    #[test]
    fn transform_keyframes_and_opacity_transition_follow_host_milliseconds() {
        let mut doc = doc(
            "<style>body{margin:0}div{position:absolute;left:20px;top:20px;width:40px;height:10px;background:red;animation:spin 1000ms linear infinite}section{position:absolute;top:60px;width:40px;height:20px;background:blue;transition:opacity 100ms linear}@keyframes spin{to{transform:rotate(360deg)}}</style><div></div><section></section>",
        );
        let element = find(&doc, "div");
        let fading = find(&doc, "section");
        let initial = doc.paint().unwrap();
        doc.set_time(250.0).unwrap();
        assert_ne!(doc.computed_style(element, "transform").unwrap(), "none");
        assert_ne!(initial, doc.paint().unwrap());
        doc.set_style(fading, "opacity", "0", "").unwrap();
        doc.paint().unwrap();
        doc.set_time(300.0).unwrap();
        let opacity: f32 = doc
            .computed_style(fading, "opacity")
            .unwrap()
            .parse()
            .unwrap();
        assert!((opacity - 0.5).abs() < 0.01, "halfway opacity: {opacity}");
        doc.set_time(350.0).unwrap();
        assert!(
            doc.computed_style(fading, "opacity")
                .unwrap()
                .parse::<f32>()
                .unwrap()
                < 0.00001
        );
    }

    #[test]
    fn reduced_motion_media_query_cancels_and_restores_shadow_animations() {
        let mut doc = doc("<style>body{margin:0}</style><section></section>");
        let shadow = doc.attach_shadow(find(&doc, "section")).unwrap();
        doc.set_inner_html(shadow, "<style>div{width:30px;height:10px;background:red;animation:spin 1s linear infinite;transition:opacity 150ms ease}@keyframes spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){div{animation:none;transition:none}}@media(prefers-reduced-motion:no-preference){div{color:blue}}</style><div></div>").unwrap();
        let spinner = doc.query(shadow, "div").unwrap()[0];
        doc.paint().unwrap();
        doc.set_time(250.0).unwrap();
        assert_ne!(doc.computed_style(spinner, "transform").unwrap(), "none");
        doc.set_reduced_motion(true);
        assert_eq!(
            doc.computed_style(spinner, "animation-name").unwrap(),
            "none"
        );
        assert_eq!(
            doc.computed_style(spinner, "transition-duration").unwrap(),
            "0s"
        );
        assert_eq!(doc.computed_style(spinner, "transform").unwrap(), "none");
        doc.paint().unwrap();
        doc.set_time(500.0).unwrap();
        assert!(
            doc.paint().unwrap().is_empty(),
            "reduced-motion spinner stops invalidating pixels"
        );
        doc.set_viewport(120, 120, 1.0).unwrap();
        assert_eq!(
            doc.computed_style(spinner, "animation-name").unwrap(),
            "none"
        );
        doc.set_reduced_motion(false);
        assert_eq!(
            doc.computed_style(spinner, "animation-name").unwrap(),
            "spin"
        );
    }

    #[test]
    fn hidden_loading_subtree_cancels_ticks_and_showing_restarts_animation() {
        let mut doc = doc(
            "<style>body{margin:0}section{position:absolute;inset:0}div{position:absolute;left:30px;top:30px;width:30px;height:10px;background:red;animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style><canvas></canvas><section><div></div></section>",
        );
        let loading = find(&doc, "section");
        let spinner = find(&doc, "div");
        let initial = doc.paint().unwrap();
        doc.set_time(250.0).unwrap();
        assert_ne!(doc.paint().unwrap(), initial);
        doc.set_style(loading, "display", "none", "").unwrap();
        doc.set_time(300.0).unwrap();
        doc.paint().unwrap();
        assert!(!doc.document.is_animating());
        doc.set_time(400.0).unwrap();
        assert!(doc.paint().unwrap().is_empty());
        doc.set_time(1400.0).unwrap();
        assert!(doc.paint().unwrap().is_empty());
        assert_eq!(find(&doc, "div"), spinner);
        doc.set_style(loading, "display", "block", "").unwrap();
        doc.set_time(1500.0).unwrap();
        let restarted = doc.paint().unwrap();
        assert_eq!(
            restarted, initial,
            "display restoration restarts the animation"
        );
        assert!(doc.document.is_animating());
        doc.set_time(1750.0).unwrap();
        assert_ne!(doc.paint().unwrap(), restarted);
    }

    #[test]
    fn number_stepper_geometry_tracks_native_text_layout_transform_and_eligibility() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0;background:#123}section{transform:translate(20px,20px)}input{width:120px;height:32px;box-sizing:border-box;padding:6px;border:1px solid #789;color:white;background:#182d3e;font:13px sans-serif}</style><section><input type=number min=0.1 max=2 step=0.05 value=0.65></section>",
            240, 100, 1.0,
            include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec(),
        ).unwrap();
        let input = find(&doc, "input");
        let idle = doc.paint().unwrap();
        doc.set_hover(input).unwrap();
        let hover = doc.paint().unwrap();
        assert_ne!(hover, idle, "desktop number buttons appear on hover");
        doc.focus(input, false).unwrap();
        let focused = doc.paint().unwrap();
        for y in 28..44 {
            let pixel = &focused[(y * 240 + 19) * 4..(y * 240 + 19) * 4 + 4];
            assert_eq!(
                pixel,
                &[255, 255, 255, 255],
                "the auto ring closes its outer left edge at {y}"
            );
            for x in [20, 21] {
                let inner = &focused[(y * 240 + x) * 4..(y * 240 + x) * 4 + 4];
                assert_eq!(
                    inner,
                    &[16, 16, 16, 255],
                    "the inner ring overlays the authored border"
                );
            }
            let interior = &focused[(y * 240 + 22) * 4..(y * 240 + 22) * 4 + 4];
            assert_eq!(
                interior,
                &[24, 45, 62, 255],
                "the auto ring leaves no inner white rim"
            );
        }
        let rect = doc.node(input).unwrap().number_stepper_rect().unwrap();
        let x = 20.0 + rect.center().x;
        let y = 20.0 + rect.y0 + rect.height() / 4.0;
        assert_eq!(doc.number_stepper_hit(input, x, y).unwrap(), 1);
        assert_eq!(
            doc.number_stepper_hit(input, x, y + rect.height() / 2.0)
                .unwrap(),
            -1
        );
        assert_eq!(doc.number_stepper_hit(input, 24.0, y).unwrap(), 0);
        doc.number_step(input, 1).unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "0.7");
        doc.number_step(input, -1).unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "0.65");
        doc.set_input_value(input, "0.42").unwrap();
        doc.input_step(input, 1).unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "0.45");
        doc.set_input_value(input, "0.42").unwrap();
        doc.input_step(input, -1).unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "0.4");
        doc.set_attribute(input, "step", Some("any".into()))
            .unwrap();
        assert!(doc.input_step(input, 1).is_err());
        doc.set_input_value(input, "0.43").unwrap();
        doc.number_step(input, 1).unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "1.43");
        for attribute in ["readonly", "disabled"] {
            doc.set_attribute(input, attribute, Some(String::new()))
                .unwrap();
            assert_eq!(doc.number_stepper_hit(input, x, y).unwrap(), 0);
            doc.number_step(input, -1).unwrap();
            assert_eq!(doc.input_value(input).unwrap(), "1.43");
            doc.set_attribute(input, attribute, None).unwrap();
        }
    }

    #[test]
    fn validation_popup_keeps_its_arrow_on_the_invalid_field_when_viewport_clamped() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0}input{position:absolute;left:256px;top:340px;width:120px;height:32px;box-sizing:border-box}</style><input type=number required>",
            400, 400, 1.0,
            include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec(),
        ).unwrap();
        let input = find(&doc, "input");
        doc.focus(input, false).unwrap();
        doc.show_validation_message(input, "Please fill out this field.")
            .unwrap();
        let popup = doc.document.validation_message_popup().unwrap();
        assert!(popup.above);
        assert!(popup.rect[0] + popup.rect[2] <= 396.0);
        assert!((popup.rect[0] + popup.arrow_x - 264.0).abs() < 0.1);
        assert!((popup.rect[1] + popup.rect[3] + 8.0 - 340.0).abs() < 0.1);
        doc.set_style(input, "top", "24px", "").unwrap();
        doc.paint().unwrap();
        let popup = doc.document.validation_message_popup().unwrap();
        assert!(!popup.above);
        assert!((popup.rect[1] - 64.0).abs() < 0.1);
        doc.set_attribute(input, "disabled", Some(String::new()))
            .unwrap();
        doc.paint().unwrap();
        assert!(doc.document.validation_message_popup().is_none());
    }

    #[test]
    fn validation_feedback_uses_native_text_and_clears_with_control_lifecycle() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0;background:#123}input{width:80px;height:20px}</style><input type=number><button>Next</button>",
            320, 160, 1.0,
            include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec(),
        ).unwrap();
        let input = find(&doc, "input");
        doc.focus(input, false).unwrap();
        let before = doc.paint().unwrap();
        doc.show_validation_message(input, "Please enter a valid number.")
            .unwrap();
        let painted = doc.paint().unwrap();
        assert_ne!(painted, before);
        let popup = doc.document.validation_message_popup().unwrap();
        assert!(popup.layout.width() > 60.0 && popup.layout.height() > 10.0);
        assert!(popup.rect[0] >= 0.0 && popup.rect[0] + popup.rect[2] <= 320.0);
        doc.set_input_text(input, "0.8").unwrap();
        assert!(doc.document.validation_message_popup().is_none());
        doc.show_validation_message(input, "Please enter a valid number.")
            .unwrap();
        doc.focus(find(&doc, "button"), false).unwrap();
        assert!(doc.document.validation_message_popup().is_none());
        doc.focus(input, false).unwrap();
        doc.show_validation_message(input, "Please enter a valid number.")
            .unwrap();
        doc.remove(input).unwrap();
        doc.paint().unwrap();
        assert!(doc.document.validation_message_popup().is_none());
    }

    #[test]
    fn hidden_shadow_descendants_have_no_cssom_boxes_and_restore_identity() {
        let mut doc = doc("<style>body{margin:0}section{padding:12px}</style><section></section>");
        let host = find(&doc, "section");
        let shadow = doc.attach_shadow(host).unwrap();
        doc.set_inner_html(shadow, "<style>div{display:contents}button{width:40px;height:30px}</style><div><button>Go</button></div>").unwrap();
        let child = doc.query(shadow, "button").unwrap()[0];
        let before = doc.rect(child).unwrap();
        assert!(before[2] > 0.0);
        doc.set_style(host, "display", "none", "").unwrap();
        assert_eq!(doc.rect(child).unwrap(), vec![0.0; 4]);
        assert_eq!(doc.scroll_metrics(child).unwrap(), vec![0.0; 8]);
        let id = NodeId::from_u64(child);
        assert!(doc.document.node_client_rects(id).is_empty());
        let offset = doc.document.offset_rect(id).unwrap();
        assert_eq!([offset.x, offset.y, offset.width, offset.height], [0.0; 4]);
        doc.set_style(host, "display", "block", "").unwrap();
        assert_eq!(doc.query(shadow, "button").unwrap()[0], child);
        assert_eq!(doc.rect(child).unwrap(), before);
    }

    #[test]
    fn scrolling_moves_descendant_client_rects_but_not_the_scrollport() {
        let mut doc = doc(
            "<style>body{margin:0}section{margin:10px;width:60px;height:40px;overflow:auto}div{width:140px;height:160px}</style><section><div></div></section>",
        );
        let host = find(&doc, "section");
        let content = find(&doc, "div");
        let host_before = doc.rect(host).unwrap();
        let content_before = doc.rect(content).unwrap();
        doc.scroll_to(host, 20.0, 30.0).unwrap();
        assert_eq!(doc.rect(host).unwrap(), host_before);
        let content_after = doc.rect(content).unwrap();
        assert_eq!(content_after[0], content_before[0] - 20.0);
        assert_eq!(content_after[1], content_before[1] - 30.0);
    }

    #[test]
    fn layout_shrink_clamps_existing_scroll_offsets_before_geometry_reads() {
        let mut doc = doc(
            "<style>html,body{margin:0}section{height:50vh;width:60px;overflow:auto}div{height:160px;width:140px}</style><section><div></div></section>",
        );
        let host = find(&doc, "section");
        let content = find(&doc, "div");
        doc.scroll_to(host, 1000.0, 1000.0).unwrap();
        assert!(doc.scroll_metrics(host).unwrap()[1] > 100.0);
        doc.set_viewport(100, 400, 1.0).unwrap();
        assert_eq!(doc.scroll_metrics(host).unwrap()[1], 0.0);
        doc.set_style(content, "width", "20px", "").unwrap();
        assert_eq!(doc.scroll_metrics(host).unwrap()[0], 0.0);
        doc.set_style(host, "height", "600px", "").unwrap();
        let root = doc.document_element();
        doc.scroll_to(root, 0.0, 1000.0).unwrap();
        assert!(doc.scroll_metrics(root).unwrap()[1] > 0.0);
        doc.set_style(host, "height", "40px", "").unwrap();
        assert_eq!(doc.scroll_metrics(root).unwrap()[1], 0.0);
    }

    #[test]
    fn touch_pan_axes_reuse_computed_style_and_cross_shadow_hosts() {
        let mut doc = doc(
            "<style>body{margin:0}section{width:60px;height:50px;overflow:auto}</style><section><div style='width:140px;height:120px'></div></section>",
        );
        let section = find(&doc, "section");
        let target = find(&doc, "div");
        for (value, expected) in [
            ("auto", 3),
            ("none", 0),
            ("pan-x", 1),
            ("pan-y", 2),
            ("manipulation", 3),
        ] {
            doc.set_style(target, "touch-action", value, "").unwrap();
            assert_eq!(doc.touch_pan_axes(target).unwrap(), expected, "{value}");
        }
        doc.set_style(target, "touch-action", "pan-x", "").unwrap();
        doc.set_style(section, "touch-action", "pan-y", "").unwrap();
        assert_eq!(doc.touch_pan_axes(target).unwrap(), 0);
        doc.set_style(section, "touch-action", "auto", "").unwrap();
        doc.set_style(target, "touch-action", "auto", "").unwrap();
        doc.set_style(find(&doc, "body"), "touch-action", "none", "")
            .unwrap();
        assert_eq!(
            doc.touch_pan_axes(target).unwrap(),
            3,
            "the nearest scroller consumes both axes before body"
        );
        let shadow = doc.attach_shadow(section).unwrap();
        doc.set_inner_html(
            shadow,
            "<style>div{width:140px;height:120px}</style><div>Touch</div>",
        )
        .unwrap();
        let inner = doc.query(shadow, "div").unwrap()[0];
        doc.set_style(section, "touch-action", "none", "").unwrap();
        assert_eq!(
            doc.touch_pan_axes(inner).unwrap(),
            0,
            "host policy applies to shadow descendants"
        );
    }

    #[test]
    fn scroll_chain_crosses_shadow_hosts_and_updates_rect_hit_and_clip() {
        let mut doc = doc(
            "<style>body{margin:0}section{width:80px;height:60px;overflow:auto}</style><section></section>",
        );
        let host = find(&doc, "section");
        let shadow = doc.attach_shadow(host).unwrap();
        doc.set_inner_html(shadow, "<style>div{height:140px}button{display:block;width:60px;height:30px;margin-top:100px;background:red}</style><div><button>Go</button></div>").unwrap();
        let button = doc.query(shadow, "button").unwrap()[0];
        assert!(doc.scroll_metrics(host).unwrap()[3] >= 140.0);
        let before = doc.rect(button).unwrap();
        let changed = doc.scroll_by_user(button, 0.0, 100.0).unwrap();
        assert!(
            changed.contains(&host),
            "scroll must chain across the shadow root"
        );
        assert!(doc.scroll_metrics(host).unwrap()[1] > 0.0);
        assert!(doc.rect(button).unwrap()[1] < before[1]);
        doc.scroll_to(host, 0.0, 10000.0).unwrap();
        let metrics = doc.scroll_metrics(host).unwrap();
        assert!(metrics[1] <= metrics[3] - metrics[5] + 0.01);
        let rect = doc.rect(button).unwrap();
        if rect[1] >= 0.0 && rect[1] < 55.0 {
            assert_eq!(doc.hit(10.0, (rect[1] + 3.0) as f32).unwrap(), button);
        }
        assert_ne!(
            doc.hit(10.0, 80.0).unwrap(),
            button,
            "overflow clip rejects the child outside the scrollport"
        );
        doc.scroll_to(host, 0.0, 0.0).unwrap();
        assert_eq!(doc.rect(button).unwrap(), before);
    }

    #[test]
    fn clone_template_number_draft_and_focus_preserve_native_dom_state() {
        let mut doc = doc(
            "<template><input type=number value=3.25></template><section><input type=number><button disabled>Disabled</button><span tabindex=-1>Focus</span></section>",
        );
        let template = find(&doc, "template");
        let original = doc.template_content(template).unwrap();
        let cloned = doc.clone_node(template, true).unwrap();
        let contents = doc.template_content(cloned).unwrap();
        assert_ne!(original, contents);
        let input = doc.query(contents, "input").unwrap()[0];
        doc.set_input_value(input, "7.5").unwrap();
        assert_eq!(
            doc.input_value(doc.query(original, "input").unwrap()[0])
                .unwrap(),
            "3.25"
        );
        let shallow = doc.clone_node(template, false).unwrap();
        let shallow_contents = doc.template_content(shallow).unwrap();
        assert!(doc.children(shallow_contents).unwrap().is_empty());
        let dynamic = doc.create_element("template").unwrap();
        doc.set_inner_html(dynamic, "<label><input type=number value=8></label>")
            .unwrap();
        let dynamic_content = doc.template_content(dynamic).unwrap();
        assert_eq!(doc.query(dynamic_content, "input").unwrap().len(), 1);
        assert!(doc.children(dynamic).unwrap().is_empty());
        assert!(doc.inner_html(dynamic).unwrap().contains("<label>"));
        doc.set_inner_html(dynamic, "<span>replacement</span>")
            .unwrap();
        assert_eq!(doc.query(dynamic_content, "input").unwrap().len(), 0);
        assert_eq!(doc.query(dynamic_content, "span").unwrap().len(), 1);
        let input = find(&doc, "section input");
        doc.set_input_text(input, "1e-").unwrap();
        assert_eq!(doc.input_text(input).unwrap(), "1e-");
        assert_eq!(doc.input_value(input).unwrap(), "");
        assert!(doc.input_bad_input(input).unwrap());
        doc.set_input_value(input, "bad").unwrap();
        assert!(!doc.input_bad_input(input).unwrap());
        doc.set_input_text(input, "1e-2").unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "1e-2");
        doc.focus(input, false).unwrap();
        assert_eq!(doc.focused(), input);
        doc.set_attribute(input, "disabled", Some(String::new()))
            .unwrap();
        assert_eq!(doc.focused(), 0);
        doc.focus(input, false).unwrap();
        assert_eq!(doc.focused(), 0);
        let span = find(&doc, "span");
        doc.focus(span, false).unwrap();
        assert_eq!(
            doc.focused(),
            span,
            "negative tabindex supports programmatic focus"
        );
        doc.remove(span).unwrap();
        assert_eq!(doc.focused(), 0);
        doc.focus(span, false).unwrap();
        assert_eq!(doc.focused(), 0);
    }

    #[test]
    fn details_and_shadow_interaction_pseudo_classes_update_live_layout() {
        let mut doc = doc("<section></section>");
        let host = find(&doc, "section");
        let shadow = doc.attach_shadow(host).unwrap();
        doc.set_inner_html(shadow,"<style>:host(:hover){color:red}:host(:active){background:blue}</style><details><summary>Diagnostics</summary><pre>message</pre></details>").unwrap();
        let details = doc.query(shadow, "details").unwrap()[0];
        let summary = doc.query(shadow, "summary").unwrap()[0];
        let pre = doc.query(shadow, "pre").unwrap()[0];
        assert_eq!(doc.computed_style(pre, "display").unwrap(), "none");
        doc.set_attribute(details, "open", Some(String::new()))
            .unwrap();
        assert_ne!(doc.computed_style(pre, "display").unwrap(), "none");
        doc.set_hover(summary).unwrap();
        assert_eq!(doc.computed_style(host, "color").unwrap(), "rgb(255, 0, 0)");
        doc.set_active(summary).unwrap();
        assert_eq!(
            doc.computed_style(host, "background-color").unwrap(),
            "rgb(0, 0, 255)"
        );
        doc.set_active(0).unwrap();
        doc.set_hover(0).unwrap();
        assert_ne!(doc.computed_style(host, "color").unwrap(), "rgb(255, 0, 0)");
    }

    #[test]
    fn input_selection_uses_the_native_editor_and_only_paints_while_focused() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0}input{width:80px;height:24px;color:white;background:#182b3a}</style><input value=0.65><button>Next</button>",
            140, 60, 1.0,
            include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec(),
        ).unwrap();
        let input = find(&doc, "input");
        let button = find(&doc, "button");
        let selection = |doc: &UiDocument| {
            doc.element(input)
                .unwrap()
                .element_data()
                .unwrap()
                .text_input_data()
                .unwrap()
                .editor
                .selected_text()
                .map(str::to_owned)
        };
        assert!(!doc.select_input_text(input).unwrap());
        doc.focus(input, false).unwrap();
        assert_eq!(selection(&doc), None);
        assert!(doc.select_input_text(input).unwrap());
        assert_eq!(selection(&doc).as_deref(), Some("0.65"));
        doc.set_input_value(input, "0.65").unwrap();
        assert_eq!(selection(&doc).as_deref(), Some("0.65"));
        let selected_pixels = |rgba: &[u8]| {
            rgba.chunks_exact(4)
                .filter(|pixel| **pixel == [25, 103, 210, 255])
                .count()
        };
        assert!(selected_pixels(&doc.paint().unwrap()) > 10);
        doc.set_input_text(input, "0.8").unwrap();
        assert_eq!(selection(&doc), None);
        assert!(doc.select_input_text(input).unwrap());
        doc.focus(button, false).unwrap();
        assert!(!doc.select_input_text(input).unwrap());
        assert_eq!(doc.focused(), button);
        assert_eq!(selected_pixels(&doc.paint().unwrap()), 0);
    }

    #[test]
    fn focus_eligibility_resolves_targets_without_transferring_current_focus() {
        let mut doc = doc("<input id=current><section><input id=next></section>");
        let current = find(&doc, "#current");
        let next = find(&doc, "#next");
        let section = find(&doc, "section");
        doc.focus(current, false).unwrap();
        assert!(doc.can_focus(next).unwrap());
        assert_eq!(doc.focused(), current);
        assert!(doc.matches(current, ":focus-visible").unwrap());
        assert!(!doc.matches(next, ":focus").unwrap());
        doc.set_attribute(next, "disabled", Some(String::new()))
            .unwrap();
        assert!(!doc.can_focus(next).unwrap());
        assert_eq!(doc.focused(), current);
        doc.set_attribute(next, "disabled", None).unwrap();
        doc.set_style(section, "display", "none", "").unwrap();
        assert!(!doc.can_focus(next).unwrap());
        assert_eq!(doc.focused(), current);
        doc.set_style(section, "display", "block", "").unwrap();
        assert!(doc.can_focus(next).unwrap());
        assert_eq!(doc.focused(), current);
        doc.remove(next).unwrap();
        assert!(!doc.can_focus(next).unwrap());
        assert_eq!(doc.focused(), current);
    }

    #[test]
    fn native_focus_outline_paints_and_retires_with_control_eligibility() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0}section>*{position:absolute;left:20px;top:20px;width:60px;height:24px;margin:0;padding:0;border:0;display:block}</style><section><button></button><input type=checkbox><select><option>A</option></select><a href=\"#target\"></a><span tabindex=-1></span></section>",
            100, 100, 1.0,
            include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec(),
        ).unwrap();
        let section = find(&doc, "section");
        let unfocused = doc.paint().unwrap();
        for selector in ["button", "input", "select", "a", "span"] {
            let control = find(&doc, selector);
            doc.focus(control, false).unwrap();
            assert_eq!(doc.focused(), control, "{selector}");
            assert!(doc.matches(control, ":focus").unwrap());
            assert_eq!(
                doc.computed_style(control, "outline-style").unwrap(),
                "auto",
                "{selector}"
            );
            assert_eq!(doc.computed_style(control, "outline-width").unwrap(), "1px");
            assert_eq!(
                doc.computed_style(control, "outline-color").unwrap(),
                "rgb(16, 16, 16)"
            );
            let pixels = doc.paint().unwrap();
            let pixel = &pixels[4 * 3019..4 * 3019 + 4];
            assert_eq!(
                pixel[3] > 0,
                true,
                "{selector} outline must paint outside its box"
            );
            assert_ne!(pixels, unfocused, "{selector} focus paints a visible ring");
            doc.focus(0, false).unwrap();
            assert_eq!(
                doc.computed_style(control, "outline-style").unwrap(),
                "none"
            );
            assert_eq!(
                doc.paint().unwrap(),
                unfocused,
                "{selector} outline retires"
            );
        }
        let button = find(&doc, "button");
        doc.focus(button, false).unwrap();
        doc.set_attribute(button, "disabled", Some(String::new()))
            .unwrap();
        assert_eq!(doc.focused(), 0);
        doc.focus(button, false).unwrap();
        assert_eq!(doc.focused(), 0);
        doc.set_attribute(button, "disabled", None).unwrap();
        doc.focus(button, false).unwrap();
        doc.set_style(section, "display", "none", "").unwrap();
        assert_eq!(doc.computed_style(section, "display").unwrap(), "none");
        assert_eq!(doc.focused(), 0);
        doc.focus(button, false).unwrap();
        assert_eq!(doc.focused(), 0);
        doc.set_style(section, "display", "block", "").unwrap();
        doc.focus(button, false).unwrap();
        assert_eq!(doc.focused(), button);
        doc.set_style(button, "outline", "none", "").unwrap();
        assert_eq!(doc.computed_style(button, "outline-style").unwrap(), "none");
        doc.remove(button).unwrap();
        assert_eq!(doc.focused(), 0);
    }

    #[test]
    fn explicit_radial_gradient_lengths_follow_device_scale() {
        for scale in [1, 2] {
            let width = 256 * scale;
            let mut doc = UiDocument::new(
                "<style>html,body{margin:0;width:100%;height:100%}body{background:radial-gradient(ellipse 80px 45px at 120px 50%,red,transparent 40px),black}</style>",
                width, 128 * scale, scale as f32, Vec::new(),
            ).unwrap();
            let pixels = doc.paint().unwrap();
            let red = |x, y| pixels[(4 * scale * (y * width + x)) as usize];
            assert!(red(120, 64) > 240);
            assert!((100..150).contains(&red(140, 64)));
            assert!(red(162, 64) < 10);
        }
    }

    #[test]
    fn fractional_borders_keep_all_four_edges_on_retina() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0;background:black}div{position:absolute;left:8px;top:8px;box-sizing:border-box;width:20px;height:20px;border:.5px solid red}</style><div></div>",
            80, 80, 2.0, Vec::new(),
        ).unwrap();
        let pixels = doc.paint().unwrap();
        let red = |x: usize, y: usize| pixels[4 * (y * 80 + x)];
        for (x, y) in [(16, 36), (55, 36), (36, 16), (36, 55)] {
            assert!(red(x, y) > 240, "missing edge at {x},{y}");
        }
        assert_eq!(red(17, 36), 0);
        assert_eq!(red(54, 36), 0);
    }

    #[test]
    fn authored_range_parts_paint_and_share_pointer_travel() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0;background:black}input{appearance:none;position:absolute;left:0;top:0;width:100px;height:24px;margin:0}input::-webkit-slider-runnable-track{height:6px;background:linear-gradient(90deg, lime 25%, blue 25%)}input::-webkit-slider-thumb{width:10px;height:22px;background:red}</style><input type=range min=0 max=100 value=50>",
            110, 32, 1.0, Vec::new(),
        ).unwrap();
        let input = find(&doc, "input");
        let pixels = doc.paint().unwrap();
        let pixel = |x: usize, y: usize| &pixels[4 * (y * 110 + x)..4 * (y * 110 + x + 1)];
        assert_eq!(pixel(15, 12), [0, 255, 0, 255]);
        assert_eq!(pixel(35, 12), [0, 0, 255, 255]);
        assert_eq!(pixel(46, 4), [255, 0, 0, 255]);
        assert_eq!(pixel(44, 4), [0, 0, 0, 255]);
        doc.range_pointer(input, 5.0, 12.0).unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "0");
        doc.range_pointer(input, 90.0, 12.0).unwrap();
        assert_eq!(doc.input_value(input).unwrap(), "94");
    }

    #[test]
    fn raster_bytes_are_premultiplied_rgba_with_group_opacity() {
        let mut doc = doc(
            "<style>body{margin:0}section{width:50px;height:50px;background:red;opacity:.5}div{width:50px;height:50px;background:blue}</style><section><div></div></section>",
        );
        let bytes = doc.paint().unwrap();
        assert_eq!(&bytes[4 * 1010..4 * 1010 + 4], &[0, 0, 128, 128]);
        assert_eq!(&bytes[4 * 9090..4 * 9090 + 4], &[0, 0, 0, 0]);
    }

    #[test]
    fn prepared_regular_font_synthesizes_requested_bold_weight() {
        let mut doc = UiDocument::new("<style>body{margin:0}div{font:24px sans-serif;color:white;height:30px}b{font-weight:700}</style><div>HIM</div><div><b>HIM</b></div>",100,100,1.0,include_bytes!("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf").to_vec()).unwrap();
        let pixels = doc.paint().unwrap();
        let coverage = |top: usize| {
            pixels[top * 400..(top + 30) * 400]
                .chunks_exact(4)
                .map(|p| u64::from(p[3]))
                .sum::<u64>()
        };
        assert!(
            coverage(30) > coverage(0) * 11 / 10,
            "bold synthesis must increase glyph coverage: {} vs {}",
            coverage(30),
            coverage(0)
        );
    }
}

#[cfg(test)]
mod resource_tests {
    use super::*;

    fn resource_document(html: &str) -> UiDocument {
        UiDocument::with_resources(
            html,
            180,
            60,
            1.0,
            vec![],
            None,
            Some("https://ui.test/guide/".into()),
        )
        .unwrap()
    }

    #[test]
    fn nested_stylesheets_resolve_against_their_source_and_transport_failure_unblocks() {
        let mut doc =
            resource_document("<link rel=stylesheet href=css/main.css><div id=box></div>");
        let requests = doc.resource_requests();
        assert_eq!(requests.len(), 1);
        let first = requests[0];
        assert_eq!(
            doc.resource_url(first).unwrap(),
            "https://ui.test/guide/css/main.css"
        );
        doc.resource_response(
            first,
            b"@import './nested.css'; #box { width: 90px; height: 20px }".to_vec(),
        )
        .unwrap();
        let nested = doc.resource_requests()[0];
        assert_eq!(
            doc.resource_url(nested).unwrap(),
            "https://ui.test/guide/css/nested.css"
        );
        doc.resource_failed(nested, "package resource absent".into())
            .unwrap();
        assert_eq!(
            doc.resource_errors(),
            vec![
                "https://ui.test/guide/css/nested.css",
                "package resource absent"
            ]
        );
        assert!(doc.resource_requests().is_empty());
        assert!(!doc.document.has_pending_critical_resources());
        let box_id = doc.query(doc.root(), "#box").unwrap()[0];
        assert_eq!(doc.rect(box_id).unwrap()[2], 90.0);
        assert!(doc.resource_response(first, vec![]).is_err());
    }

    #[test]
    fn verified_data_url_image_requires_no_host_resource_reader() {
        let mut doc = resource_document(
            "<style>body{margin:0}img{width:20px;height:20px}</style><img src='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='>",
        );
        assert!(doc.resource_requests().is_empty());
        assert!(doc.resource_errors().is_empty());
        let pixels = doc.paint().unwrap();
        let offset = (10 * 180 + 10) * 4;
        assert_eq!(&pixels[offset..offset + 4], &[255, 0, 0, 255]);
    }

    #[test]
    fn removed_font_stylesheet_rejects_its_late_response() {
        let mut doc = resource_document(
            "<style id=font>@font-face{font-family:Late;src:url(late.woff2)}</style><style>span{display:inline-block;font:32px Late}</style><span>iiiWW</span>",
        );
        let requests = doc.resource_requests();
        assert_eq!(requests.len(), 1);
        let span = doc.query(doc.root(), "span").unwrap()[0];
        let before = doc.rect(span).unwrap()[2];
        let style = doc.query(doc.root(), "#font").unwrap()[0];
        doc.remove(style).unwrap();
        let font = std::fs::read(std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../devkit/node_modules/@fontsource-variable/noto-sans-sc/files/noto-sans-sc-latin-wght-normal.woff2")).unwrap();
        doc.resource_response(requests[0], font).unwrap();
        assert_eq!(
            doc.rect(span).unwrap()[2],
            before,
            "retired font source cannot change live text layout"
        );
    }

    #[test]
    fn companion_png_decodes_into_real_image_pixels() {
        let mut doc = resource_document(
            "<style>body{margin:0}img{width:20px;height:20px}</style><img src=red.png>",
        );
        let id = doc.resource_requests()[0];
        doc.resource_response(
            id,
            vec![
                137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0,
                1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248,
                207, 192, 240, 31, 0, 5, 0, 1, 255, 137, 153, 61, 29, 0, 0, 0, 0, 73, 69, 78, 68,
                174, 66, 96, 130,
            ],
        )
        .unwrap();
        assert!(doc.resource_errors().is_empty());
        let pixels = doc.paint().unwrap();
        let offset = (10 * 180 + 10) * 4;
        assert_eq!(&pixels[offset..offset + 4], &[255, 0, 0, 255]);
    }

    #[test]
    fn malformed_font_and_image_report_the_real_requested_url() {
        let mut doc = resource_document(
            "<style>@font-face { font-family: Demo; src: url('bad.woff2') } img { width:20px; height:20px }</style><img src=bad.png>",
        );
        for id in doc.resource_requests() {
            doc.resource_response(id, b"invalid payload".to_vec())
                .unwrap();
        }
        let errors = doc.resource_errors();
        assert_eq!(errors.len(), 4);
        assert!(
            errors
                .iter()
                .any(|value| value == "https://ui.test/guide/bad.woff2")
        );
        assert!(
            errors
                .iter()
                .any(|value| value == "https://ui.test/guide/bad.png")
        );
        assert!(errors.iter().any(|value| value.contains("Invalid WOFF2")));
        assert!(UiDocument::new("", 10, 10, 1.0, b"invalid font".to_vec()).is_err());
    }

    #[test]
    fn loaded_font_family_falls_back_for_missing_author_glyphs() {
        let font = include_bytes!(
            "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
        )
        .to_vec();
        let mut doc = UiDocument::with_resources(
            "<style>@font-face{font-family:PublishedFallback;src:url(fallback.woff2)}html,body{margin:0;background:white}span{display:block;color:black;font:32px/40px 'Inventory Fixture'}</style><span>× ± é €</span>",
            240, 40, 1.0, font, Some("Inventory Fixture".into()), Some("https://fonts.test/".into()),
        ).unwrap();
        let span = doc.query(doc.root(), "span").unwrap()[0];
        let uncovered = doc.paint().unwrap();
        let fallback = std::fs::read(std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../devkit/node_modules/@fontsource-variable/noto-sans-sc/files/noto-sans-sc-latin-wght-normal.woff2")).unwrap();
        for request in doc.resource_requests() {
            doc.resource_response(request, fallback.clone()).unwrap();
        }
        assert!(doc.resource_errors().is_empty());
        let implicit = doc.paint().unwrap();
        assert!(
            implicit != uncovered,
            "loading a covering font must replace missing-glyph runs"
        );
        let node = doc.document.get_node(NodeId::from_u64(span)).unwrap();
        let layout = &node
            .element_data()
            .unwrap()
            .inline_layout_data
            .as_ref()
            .unwrap()
            .layout;
        for line in layout.lines() {
            for run in line.runs() {
                assert!(
                    run.clusters()
                        .flat_map(|cluster| cluster.glyphs())
                        .all(|glyph| glyph.id != 0),
                    "every published symbol must select a covered glyph"
                );
            }
        }
        doc.set_attribute(
            span,
            "style",
            Some("font-family:'Inventory Fixture',PublishedFallback".into()),
        )
        .unwrap();
        assert!(
            doc.paint().unwrap() == implicit,
            "implicit fallback must preserve author precedence and use the published glyphs"
        );
    }

    #[test]
    fn authored_latin_family_uses_published_bootstrap_for_missing_arrow() {
        let package = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../devkit/node_modules/@fontsource-variable/noto-sans-sc");
        let font =
            std::fs::read(package.join("files/noto-sans-sc-latin-wght-normal.woff2")).unwrap();
        let mut doc = UiDocument::with_resources(
            "<link rel=stylesheet href=index.css><style>@font-face{font-family:Companion;src:url(files/noto-sans-sc-latin-wght-normal.woff2)}body{margin:0;background:white}span{display:block;font:32px/40px Companion;color:black}</style><span>→</span>",
            80, 40, 1.0, font, Some("Noto Sans SC Variable".into()), Some("https://fonts.test/".into()),
        ).unwrap();
        loop {
            let requests = doc.resource_requests();
            if requests.is_empty() {
                break;
            }
            for id in requests {
                let url = doc.resource_url(id).unwrap();
                let path = url.strip_prefix("https://fonts.test/").unwrap();
                doc.resource_response(id, std::fs::read(package.join(path)).unwrap())
                    .unwrap();
            }
        }
        assert!(doc.resource_errors().is_empty());
        let fallback = doc.paint().unwrap();
        let span = doc.query(doc.root(), "span").unwrap()[0];
        doc.set_attribute(
            span,
            "style",
            Some("font-family:'Noto Sans SC Variable'".into()),
        )
        .unwrap();
        let explicit = doc.paint().unwrap();
        assert!(
            fallback == explicit,
            "implicit fallback must use the published glyph, not tofu"
        );
        doc.set_text_content(span, "\u{10ffff}").unwrap();
        assert!(
            doc.paint().unwrap() != explicit,
            "arrow must differ from an uncovered glyph"
        );
    }

    #[test]
    fn published_woff2_subsets_extend_system_ui_with_distinct_chinese_glyphs() {
        // Exact production font dependency, with OFL license, owned by DevKit.
        // No font discovery or machine-system font participates in this gate.
        let package = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../devkit/node_modules/@fontsource-variable/noto-sans-sc");
        let font =
            std::fs::read(package.join("files/noto-sans-sc-latin-wght-normal.woff2")).unwrap();
        let mut doc = UiDocument::with_resources(
            "<link rel=stylesheet href=index.css><style>body { margin:0; font:32px/40px system-ui; color:black; background:white }</style>你好中文",
            160, 40, 1.0, font, Some("Noto Sans SC Variable".into()), Some("https://fonts.test/".into()),
        ).unwrap();
        let mut count = 0;
        loop {
            let requests = doc.resource_requests();
            if requests.is_empty() {
                break;
            }
            for id in requests {
                let url = doc.resource_url(id).unwrap();
                let path = url.strip_prefix("https://fonts.test/").unwrap();
                doc.resource_response(id, std::fs::read(package.join(path)).unwrap())
                    .unwrap();
                count += 1;
            }
        }
        assert!(
            count > 100,
            "complete companion stylesheet must be followed"
        );
        assert!(doc.resource_errors().is_empty());
        let pixels = doc.paint().unwrap();
        let tiles: Vec<Vec<u8>> = (0..4)
            .map(|tile| {
                (0..40)
                    .flat_map(|y| {
                        pixels[(y * 160 + tile * 32) * 4..(y * 160 + tile * 32 + 32) * 4]
                            .iter()
                            .copied()
                    })
                    .collect()
            })
            .collect();
        for index in 0..4 {
            assert!(
                tiles[index]
                    .chunks_exact(4)
                    .filter(|pixel| pixel[0] < 128 && pixel[3] > 128)
                    .count()
                    > 50
            );
            for other in 0..index {
                assert_ne!(
                    tiles[index], tiles[other],
                    "Chinese coverage must not collapse to one missing-glyph box"
                );
            }
        }
    }

    #[test]
    fn dom_write_dedup_keeps_clean_document_clean() {
        let mut doc = UiDocument::new(
            "<div id='label'>HP 100</div><div id='box'><span>ok</span></div><input id='inp' value='abc'>",
            160,
            80,
            1.0,
            vec![],
        )
        .unwrap();
        let label = doc.query(doc.root(), "#label").unwrap()[0];
        let box_el = doc.query(doc.root(), "#box").unwrap()[0];
        let inp = doc.query(doc.root(), "#inp").unwrap()[0];
        let _ = doc.paint().unwrap();
        assert!(!doc.is_dirty());

        // Identical writes must not mark the document dirty.
        doc.set_text_content(label, "HP 100").unwrap();
        assert!(!doc.is_dirty());
        doc.set_input_value(inp, "abc").unwrap();
        assert!(!doc.is_dirty());
        doc.set_inner_html(box_el, "<span>ok</span>").unwrap();
        let _ = doc.paint().unwrap();
        assert!(!doc.is_dirty());
        doc.set_inner_html(box_el, "<span>ok</span>").unwrap();
        assert!(!doc.is_dirty());

        // Real changes still dirty the document.
        doc.set_text_content(label, "HP 99").unwrap();
        assert!(doc.is_dirty());
    }

    #[test]
    fn promoted_canvas_layer_clears_inline_image_and_reads_cached_rect() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0}#mini{width:120px;height:80px;border-radius:12px}</style><canvas id='mini'></canvas>",
            200,
            120,
            2.0,
            vec![],
        )
        .unwrap();
        let mini = doc.query(doc.root(), "#mini").unwrap()[0];
        doc.set_canvas_image(mini, 2, 2, vec![255; 16]).unwrap();
        let _ = doc.paint().unwrap();
        assert!(!doc.is_dirty());

        doc.set_canvas_layer_promoted(mini, true).unwrap();
        assert!(doc.is_dirty());
        let _ = doc.paint().unwrap();
        assert!(!doc.is_dirty());

        // Promoting again is a no-op and keeps document clean.
        doc.set_canvas_layer_promoted(mini, true).unwrap();
        assert!(!doc.is_dirty());

        let rect = doc.element_layer_rect(mini).unwrap();
        assert_eq!(rect.len(), 7);
        assert!((rect[2] - 240.0).abs() < 1.0, "scaled width={}", rect[2]);
        assert!((rect[3] - 160.0).abs() < 1.0, "scaled height={}", rect[3]);
        assert!((rect[4] - 24.0).abs() < 1.0, "scaled radius={}", rect[4]);
        assert_eq!(rect[5..], [200.0, 120.0]);
    }

    #[test]
    fn add_font_registers_bytes_and_rejects_invalid_font() {
        let mut doc = UiDocument::new("<p>Hello</p>", 120, 40, 1.0, vec![]).unwrap();
        let ttf = include_bytes!(
            "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
        )
        .to_vec();
        doc.add_font(ttf, Some("DejaVuTest".into())).unwrap();
        assert!(doc.is_dirty());
        let err = doc.add_font(vec![0, 1, 2, 3], None).unwrap_err();
        assert!(err.contains("ui-invalid-font"), "unexpected error: {err}");
    }

    #[test]
    fn set_text_content_mutates_single_text_child_in_place() {
        let mut doc = UiDocument::new("<span id='hud'>HP 100</span>", 120, 40, 1.0, vec![]).unwrap();
        let hud = doc.query(doc.root(), "#hud").unwrap()[0];
        let _ = doc.paint().unwrap();
        let children_before = doc.children(hud).unwrap();
        assert_eq!(children_before.len(), 1);
        let text_child_id = children_before[0];

        doc.set_text_content(hud, "HP 88").unwrap();
        assert!(doc.is_dirty());
        assert_eq!(doc.text_content(hud).unwrap(), "HP 88");
        let children_after = doc.children(hud).unwrap();
        assert_eq!(
            children_after,
            vec![text_child_id],
            "single text child should be mutated in place without recreating nodes"
        );
        assert!(
            !doc.has_detached_candidates(),
            "in-place text mutation should not mark detached GC candidates"
        );
    }

    #[test]
    fn detached_candidate_tracking_reclaims_orphans_and_clears_when_clean() {
        let mut doc = UiDocument::new("<div id='host'></div>", 64, 64, 1.0, vec![]).unwrap();
        assert!(!doc.has_detached_candidates());
        let host = doc.query(doc.root(), "#host").unwrap()[0];
        let orphan = doc.create_element("span").unwrap();
        assert!(doc.has_detached_candidates());
        // While JS retains `orphan`, collect_detached must keep it alive and keep tracking.
        assert_eq!(doc.collect_detached(&[orphan]).unwrap(), 0);
        assert!(doc.has_detached_candidates());
        // Attaching `orphan` into the live tree leaves zero detached roots after collection.
        doc.insert(host, orphan, 0).unwrap();
        assert_eq!(doc.collect_detached(&[]).unwrap(), 0);
        assert!(!doc.has_detached_candidates());
        // Removing it without retaining lets collect_detached reclaim it and clear the flag.
        doc.remove(orphan).unwrap();
        assert!(doc.has_detached_candidates());
        assert_eq!(doc.collect_detached(&[]).unwrap(), 1);
        assert!(!doc.has_detached_candidates());
    }

    #[test]
    fn resolve_caches_layout_until_mutated_and_resize_box_metrics_matches() {
        let mut doc = UiDocument::new(
            "<style>body{margin:0}#box{box-sizing:content-box;width:100px;height:40px;padding:6px 8px;border:2px solid #fff;}</style><div id='box'></div>",
            320,
            200,
            1.0,
            vec![],
        )
        .unwrap();
        let box_id = doc.query(doc.root(), "#box").unwrap()[0];
        let v0 = doc.layout_version();
        let m0 = doc.resize_box_metrics(box_id).unwrap();
        assert!(doc.layout_resolved);
        assert_eq!(m0, vec![8.0, 6.0, 100.0, 40.0, 120.0, 56.0, 0.0]);
        // Repeated read without mutation must not bump layout_version or invalidate layout_resolved.
        let m1 = doc.resize_box_metrics(box_id).unwrap();
        assert_eq!(m1, m0);
        assert_eq!(doc.layout_version(), v0);
        // Mutating style invalidates layout_resolved, bumps layout_version, and updates metrics.
        doc.set_style(box_id, "width", "140px", "").unwrap();
        assert!(!doc.layout_resolved);
        assert!(doc.layout_version() > v0);
        let m2 = doc.resize_box_metrics(box_id).unwrap();
        assert!(doc.layout_resolved);
        assert_eq!(m2, vec![8.0, 6.0, 140.0, 40.0, 160.0, 56.0, 0.0]);
    }

    #[test]
    fn shadow_root_child_remove_and_collect_rebuilds_host_layout() {
        let mut doc = UiDocument::new("<div id='host'></div>", 320, 200, 1.0, vec![]).unwrap();
        let host = doc.query(doc.root(), "#host").unwrap()[0];
        let shadow = doc.attach_shadow(host).unwrap();
        let child = doc.create_element("div").unwrap();
        doc.set_style(child, "width", "100px", "").unwrap();
        doc.set_style(child, "height", "40px", "").unwrap();
        doc.insert(shadow, child, 0).unwrap();
        let _ = doc.paint().unwrap();

        doc.remove(child).unwrap();
        assert_eq!(doc.collect_detached(&[]).unwrap(), 1);
        // Must rebuild the shadow host's layout_children instead of panicking on a freed SlotMap key.
        let _ = doc.paint().unwrap();
        assert_eq!(doc.rect(host).unwrap()[3], 0.0);
    }

    #[test]
    fn shadow_root_fixed_child_remove_and_collect_prunes_hoisted_layout() {
        let mut doc = UiDocument::new(
            "<div id='host'></div><div id='sibling'>ok</div>",
            320,
            200,
            1.0,
            vec![],
        )
        .unwrap();
        let host = doc.query(doc.root(), "#host").unwrap()[0];
        let sibling = doc.query(doc.root(), "#sibling").unwrap()[0];
        let shadow = doc.attach_shadow(host).unwrap();
        let modal = doc.create_element("div").unwrap();
        doc.set_style(modal, "position", "fixed", "").unwrap();
        doc.set_style(modal, "left", "10px", "").unwrap();
        doc.set_style(modal, "top", "10px", "").unwrap();
        doc.set_style(modal, "width", "80px", "").unwrap();
        doc.set_style(modal, "height", "60px", "").unwrap();
        doc.insert(shadow, modal, 0).unwrap();
        let _ = doc.paint().unwrap();

        doc.remove(modal).unwrap();
        assert_eq!(doc.collect_detached(&[]).unwrap(), 1);
        doc.set_text_content(sibling, "updated").unwrap();
        let _ = doc.paint().unwrap();
    }

    #[test]
    fn remove_and_drop_all_children_prunes_hoisted_and_layout_children() {
        let mut doc = UiDocument::new(
            "<div id='box'><div style='position:fixed;left:0;top:0;width:40px;height:40px'></div><div style='width:50px;height:30px'></div></div>",
            320,
            200,
            1.0,
            vec![],
        )
        .unwrap();
        let container = doc.query(doc.root(), "#box").unwrap()[0];
        let _ = doc.paint().unwrap();
        assert_eq!(doc.rect(container).unwrap()[3], 30.0);

        doc.document
            .mutate()
            .remove_and_drop_all_children(NodeId::from_u64(container));
        doc.mark_dirty();
        let _ = doc.paint().unwrap();
        assert_eq!(doc.rect(container).unwrap()[3], 0.0);
    }
}
