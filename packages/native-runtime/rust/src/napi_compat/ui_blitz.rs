//! Native Node-API (napi-rs v3) binding for `forgeax-ui-blitz::UiDocument`.
//! Zero-WASM on all four platforms (macOS, Windows, Android, iOS `--jitless`).
//! Features zero-stall pipelined `vello_gpu` UI scene handoff (encoded directly inside the
//! main frame's `CommandEncoder` for a single `queue.submit()` per frame) and zero-copy
//! `NativeCanvas2D` -> `<canvas>` DOM bitmap binding.

use super::canvas2d::NativeCanvas2D;
use super::NativeRenderKernelHandle;
use forgeax_ui_blitz::UiDocument;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::collections::HashMap;
use std::sync::mpsc;

fn ui_err(msg: String) -> Error {
    Error::from_reason(msg)
}

fn to_u64(id: BigInt) -> u64 {
    id.get_u64().1
}

fn from_u64(id: u64) -> BigInt {
    BigInt::from(id)
}

type VelloScenePair = (
    forgeax_ui_blitz::vello_gpu::Scene,
    forgeax_ui_blitz::vello_gpu::Resources,
);

const VELLO_POOL_SLOTS: usize = 3;

#[napi]
pub struct NativeUiDocument {
    inner: Option<UiDocument>,
    vello_pool: Vec<VelloScenePair>,
    vello_initialized: bool,
    recycle_tx: mpsc::Sender<VelloScenePair>,
    recycle_rx: mpsc::Receiver<VelloScenePair>,
    use_cpu_fallback: bool,
    canvas_revisions: HashMap<u64, u64>,
}

impl NativeUiDocument {
    fn from_doc(doc: UiDocument) -> Self {
        let (recycle_tx, recycle_rx) = mpsc::channel();
        let use_cpu_fallback = crate::config::current().ui_cpu_fallback;
        Self {
            inner: Some(doc),
            vello_pool: Vec::with_capacity(VELLO_POOL_SLOTS),
            vello_initialized: false,
            recycle_tx,
            recycle_rx,
            use_cpu_fallback,
            canvas_revisions: HashMap::new(),
        }
    }

    fn doc(&self) -> Result<&UiDocument> {
        self.inner
            .as_ref()
            .ok_or_else(|| Error::from_reason("ui-disposed: NativeUiDocument has been freed"))
    }

    fn doc_mut(&mut self) -> Result<&mut UiDocument> {
        self.inner
            .as_mut()
            .ok_or_else(|| Error::from_reason("ui-disposed: NativeUiDocument has been freed"))
    }

    fn sync_window_cursor(&self, _kernel: &NativeRenderKernelHandle) -> Result<()> {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        if let Some(window) = _kernel.window.as_ref() {
            window.set_ui_cursor(self.doc()?.resolved_cursor());
        }
        Ok(())
    }

    fn drain_recycled(&mut self) {
        while let Ok(pair) = self.recycle_rx.try_recv() {
            if self.vello_pool.len() < VELLO_POOL_SLOTS {
                self.vello_pool.push(pair);
            }
        }
    }
}

#[napi]
impl NativeUiDocument {
    #[napi(constructor)]
    pub fn new(
        html: String,
        width: u32,
        height: u32,
        scale: f64,
        font: Uint8Array,
    ) -> Result<Self> {
        let bytes = font.as_ref().to_vec();
        forgeax_ui_blitz::register_canvas_font(bytes.clone());
        let doc = UiDocument::new(&html, width, height, scale as f32, bytes).map_err(ui_err)?;
        Ok(Self::from_doc(doc))
    }

    #[napi(factory, js_name = "with_resources")]
    pub fn with_resources(
        html: String,
        width: u32,
        height: u32,
        scale: f64,
        font: Uint8Array,
        font_family: Option<String>,
        base_url: Option<String>,
    ) -> Result<Self> {
        let bytes = font.as_ref().to_vec();
        forgeax_ui_blitz::register_canvas_font(bytes.clone());
        let doc = UiDocument::with_resources(
            &html,
            width,
            height,
            scale as f32,
            bytes,
            font_family,
            base_url,
        )
        .map_err(ui_err)?;
        Ok(Self::from_doc(doc))
    }

    #[napi(js_name = "free")]
    pub fn free(&mut self) {
        self.inner.take();
        self.vello_pool.clear();
        self.canvas_revisions.clear();
    }

    #[napi(js_name = "add_font")]
    pub fn add_font(&mut self, font: Uint8Array, family_name: Option<String>) -> Result<()> {
        self.doc_mut()?
            .add_font(font.as_ref().to_vec(), family_name)
            .map_err(ui_err)
    }

    /// Zero-copy Rust-to-Rust sync from a `NativeCanvas2D` backing store directly into a Blitz
    /// `<canvas>` DOM element. Skips work completely when the canvas revision has not changed.
    #[napi(js_name = "sync_canvas_node")]
    pub fn sync_canvas_node(&mut self, id: BigInt, canvas: &mut NativeCanvas2D) -> Result<bool> {
        let node_id = to_u64(id);
        let rev = canvas.current_revision();
        if self.canvas_revisions.get(&node_id).copied() == Some(rev) {
            return Ok(false);
        }
        let (w, h, snap_rev, arc) = canvas.snapshot_straight_rgba_arc();
        self.doc_mut()?
            .set_canvas_image_arc(node_id, w, h, arc)
            .map_err(ui_err)?;
        self.canvas_revisions.insert(node_id, snap_rev);
        Ok(true)
    }

    #[napi(js_name = "set_canvas_layer_promoted")]
    pub fn set_canvas_layer_promoted(&mut self, id: BigInt, promoted: bool) -> Result<()> {
        let node_id = to_u64(id);
        if promoted {
            self.canvas_revisions.remove(&node_id);
        }
        self.doc_mut()?
            .set_canvas_layer_promoted(node_id, promoted)
            .map_err(ui_err)
    }

    #[napi(js_name = "element_layer_rect")]
    pub fn element_layer_rect(&mut self, id: BigInt) -> Result<Float64Array> {
        self.doc_mut()?
            .element_layer_rect(to_u64(id))
            .map(Float64Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "layout_version")]
    pub fn layout_version(&mut self) -> Result<f64> {
        Ok(self.doc_mut()?.layout_version())
    }

    #[napi(js_name = "resize_box_metrics")]
    pub fn resize_box_metrics(&mut self, id: BigInt) -> Result<Float64Array> {
        self.doc_mut()?
            .resize_box_metrics(to_u64(id))
            .map(Float64Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "set_canvas_texture")]
    pub fn set_canvas_texture(&mut self, id: BigInt, texture: u32, width: u32, height: u32) -> Result<()> {
        if self.use_cpu_fallback && texture != 0 {
            return Err(ui_err("ui-gpu-canvas: requires the native GPU painter".to_string()));
        }
        self.doc_mut()?.set_canvas_texture(to_u64(id), texture, width, height).map_err(ui_err)
    }

    #[napi(js_name = "set_canvas_image")]
    pub fn set_canvas_image(
        &mut self,
        id: BigInt,
        width: u32,
        height: u32,
        rgba: Uint8Array,
    ) -> Result<()> {
        self.doc_mut()?
            .set_canvas_image(to_u64(id), width, height, rgba.as_ref().to_vec())
            .map_err(ui_err)
    }

    #[napi(js_name = "resource_requests")]
    pub fn resource_requests(&mut self) -> Result<Uint32Array> {
        Ok(Uint32Array::new(self.doc_mut()?.resource_requests()))
    }

    #[napi(js_name = "resource_url")]
    pub fn resource_url(&self, id: u32) -> Result<String> {
        self.doc()?.resource_url(id).map_err(ui_err)
    }

    #[napi(js_name = "resource_response")]
    pub fn resource_response(&mut self, id: u32, bytes: Uint8Array) -> Result<()> {
        self.doc_mut()?
            .resource_response(id, bytes.as_ref().to_vec())
            .map_err(ui_err)
    }

    #[napi(js_name = "resource_failed")]
    pub fn resource_failed(&mut self, id: u32, message: String) -> Result<()> {
        self.doc_mut()?
            .resource_failed(id, message)
            .map_err(ui_err)
    }

    #[napi(js_name = "resource_errors")]
    pub fn resource_errors(&mut self) -> Result<Vec<String>> {
        Ok(self.doc_mut()?.resource_errors())
    }

    #[napi(js_name = "root")]
    pub fn root(&self) -> Result<BigInt> {
        Ok(from_u64(self.doc()?.root()))
    }

    #[napi(js_name = "document_element")]
    pub fn document_element(&self) -> Result<BigInt> {
        Ok(from_u64(self.doc()?.document_element()))
    }

    #[napi(js_name = "node_type")]
    pub fn node_type(&self, id: BigInt) -> Result<u32> {
        self.doc()?.node_type(to_u64(id)).map(u32::from).map_err(ui_err)
    }

    #[napi(js_name = "clone_node")]
    pub fn clone_node(&mut self, id: BigInt, deep: bool) -> Result<BigInt> {
        self.doc_mut()?
            .clone_node(to_u64(id), deep)
            .map(from_u64)
            .map_err(ui_err)
    }

    #[napi(js_name = "template_content")]
    pub fn template_content(&mut self, id: BigInt) -> Result<BigInt> {
        self.doc_mut()?
            .template_content(to_u64(id))
            .map(from_u64)
            .map_err(ui_err)
    }

    #[napi(js_name = "tag_name")]
    pub fn tag_name(&self, id: BigInt) -> Result<String> {
        self.doc()?.tag_name(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "namespace_uri")]
    pub fn namespace_uri(&self, id: BigInt) -> Result<Option<String>> {
        self.doc()?.namespace_uri(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "parent")]
    pub fn parent(&self, id: BigInt) -> Result<BigInt> {
        self.doc()?.parent(to_u64(id)).map(from_u64).map_err(ui_err)
    }

    #[napi(js_name = "children")]
    pub fn children(&self, id: BigInt) -> Result<BigUint64Array> {
        self.doc()?
            .children(to_u64(id))
            .map(BigUint64Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "query")]
    pub fn query(&self, scope: BigInt, selector: String) -> Result<BigUint64Array> {
        self.doc()?
            .query(to_u64(scope), &selector)
            .map(BigUint64Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "matches")]
    pub fn matches(&self, id: BigInt, selector: String) -> Result<bool> {
        self.doc()?.matches(to_u64(id), &selector).map_err(ui_err)
    }

    #[napi(js_name = "create_element")]
    pub fn create_element(&mut self, tag: String) -> Result<BigInt> {
        self.doc_mut()?
            .create_element(&tag)
            .map(from_u64)
            .map_err(ui_err)
    }

    #[napi(js_name = "create_element_ns")]
    pub fn create_element_ns(&mut self, namespace: Option<String>, tag: String) -> Result<BigInt> {
        self.doc_mut()?
            .create_element_ns(namespace, &tag)
            .map(from_u64)
            .map_err(ui_err)
    }

    #[napi(js_name = "create_text")]
    pub fn create_text(&mut self, text: String) -> Result<BigInt> {
        Ok(from_u64(self.doc_mut()?.create_text(&text)))
    }

    #[napi(js_name = "create_fragment")]
    pub fn create_fragment(&mut self) -> Result<BigInt> {
        Ok(from_u64(self.doc_mut()?.create_fragment()))
    }

    #[napi(js_name = "attach_shadow")]
    pub fn attach_shadow(&mut self, id: BigInt) -> Result<BigInt> {
        self.doc_mut()?
            .attach_shadow(to_u64(id))
            .map(from_u64)
            .map_err(ui_err)
    }

    #[napi(js_name = "shadow_root")]
    pub fn shadow_root(&self, id: BigInt) -> Result<BigInt> {
        self.doc()?
            .shadow_root(to_u64(id))
            .map(from_u64)
            .map_err(ui_err)
    }

    #[napi(js_name = "shadow_host")]
    pub fn shadow_host(&self, id: BigInt) -> Result<BigInt> {
        self.doc()?
            .shadow_host(to_u64(id))
            .map(from_u64)
            .map_err(ui_err)
    }

    #[napi(js_name = "attribute")]
    pub fn attribute(&self, id: BigInt, attr: String) -> Result<Option<String>> {
        self.doc()?.attribute(to_u64(id), &attr).map_err(ui_err)
    }

    #[napi(js_name = "attribute_names")]
    pub fn attribute_names(&self, id: BigInt) -> Result<Vec<String>> {
        self.doc()?.attribute_names(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "set_attribute")]
    pub fn set_attribute(
        &mut self,
        id: BigInt,
        attr: String,
        value: Option<String>,
    ) -> Result<()> {
        self.doc_mut()?
            .set_attribute(to_u64(id), &attr, value)
            .map_err(ui_err)
    }

    #[napi(js_name = "show_modal")]
    pub fn show_modal(&mut self, id: BigInt) -> Result<bool> {
        self.doc_mut()?.show_modal(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "active_modal")]
    pub fn active_modal(&self) -> Result<BigInt> {
        Ok(from_u64(self.doc()?.active_modal()))
    }

    #[napi(js_name = "insert")]
    pub fn insert(&mut self, parent: BigInt, child: BigInt, before: BigInt) -> Result<()> {
        self.doc_mut()?
            .insert(to_u64(parent), to_u64(child), to_u64(before))
            .map_err(ui_err)
    }

    #[napi(js_name = "remove")]
    pub fn remove(&mut self, id: BigInt) -> Result<()> {
        let node_id = to_u64(id);
        self.canvas_revisions.remove(&node_id);
        self.doc_mut()?.remove(node_id).map_err(ui_err)
    }

    #[napi(js_name = "text_content")]
    pub fn text_content(&self, id: BigInt) -> Result<String> {
        self.doc()?.text_content(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "set_text_content")]
    pub fn set_text_content(&mut self, id: BigInt, text: String) -> Result<()> {
        self.doc_mut()?
            .set_text_content(to_u64(id), &text)
            .map_err(ui_err)
    }

    #[napi(js_name = "inner_html")]
    pub fn inner_html(&self, id: BigInt) -> Result<String> {
        self.doc()?.inner_html(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "set_inner_html")]
    pub fn set_inner_html(&mut self, id: BigInt, html: String) -> Result<()> {
        self.doc_mut()?
            .set_inner_html(to_u64(id), &html)
            .map_err(ui_err)
    }

    #[napi(js_name = "style_value")]
    pub fn style_value(&self, id: BigInt, property: String) -> Result<String> {
        self.doc()?.style_value(to_u64(id), &property).map_err(ui_err)
    }

    #[napi(js_name = "set_style")]
    pub fn set_style(
        &mut self,
        id: BigInt,
        property: String,
        value: String,
        priority: String,
    ) -> Result<()> {
        self.doc_mut()?
            .set_style(to_u64(id), &property, &value, &priority)
            .map_err(ui_err)
    }

    #[napi(js_name = "computed_style")]
    pub fn computed_style(&mut self, id: BigInt, property: String) -> Result<String> {
        self.doc_mut()?
            .computed_style(to_u64(id), &property)
            .map_err(ui_err)
    }

    #[napi(js_name = "rect")]
    pub fn rect(&mut self, id: BigInt) -> Result<Float64Array> {
        self.doc_mut()?
            .rect(to_u64(id))
            .map(Float64Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "set_viewport")]
    pub fn set_viewport(&mut self, width: u32, height: u32, scale: f64) -> Result<()> {
        self.doc_mut()?
            .set_viewport(width, height, scale as f32)
            .map_err(ui_err)
    }

    #[napi(js_name = "set_safe_area_insets")]
    pub fn set_safe_area_insets(&mut self, top: f64, right: f64, bottom: f64, left: f64) -> Result<()> {
        self.doc_mut()?
            .set_safe_area_insets(top as f32, right as f32, bottom as f32, left as f32)
            .map_err(Error::from_reason)
    }

    #[napi(js_name = "set_reduced_motion")]
    pub fn set_reduced_motion(&mut self, reduce: bool) -> Result<()> {
        self.doc_mut()?.set_reduced_motion(reduce);
        Ok(())
    }

    #[napi(js_name = "set_time")]
    pub fn set_time(&mut self, time_ms: f64) -> Result<()> {
        self.doc_mut()?.set_time(time_ms).map_err(ui_err)
    }

    #[napi(js_name = "show_validation_message")]
    pub fn show_validation_message(&mut self, id: BigInt, message: String) -> Result<()> {
        self.doc_mut()?
            .show_validation_message(to_u64(id), &message)
            .map_err(ui_err)
    }

    #[napi(js_name = "can_focus")]
    pub fn can_focus(&mut self, id: BigInt) -> Result<bool> {
        self.doc_mut()?.can_focus(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "sequential_focus_target")]
    pub fn sequential_focus_target(&mut self, reverse: bool) -> Result<BigInt> {
        Ok(from_u64(self.doc_mut()?.sequential_focus_target(reverse)))
    }

    #[napi(js_name = "focus")]
    pub fn focus(&mut self, id: BigInt, by_pointer: bool) -> Result<()> {
        self.doc_mut()?
            .focus(to_u64(id), by_pointer)
            .map_err(ui_err)
    }

    #[napi(js_name = "select_input_text")]
    pub fn select_input_text(&mut self, id: BigInt) -> Result<bool> {
        self.doc_mut()?
            .select_input_text(to_u64(id))
            .map_err(ui_err)
    }

    #[napi(js_name = "keyboard_focus")]
    pub fn keyboard_focus(&mut self) -> Result<()> {
        self.doc_mut()?.keyboard_focus();
        Ok(())
    }

    #[napi(js_name = "set_hover")]
    pub fn set_hover(&mut self, id: BigInt) -> Result<()> {
        self.doc_mut()?.set_hover(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "set_hover_at")]
    pub fn set_hover_at(&mut self, id: BigInt, x: f64, y: f64) -> Result<()> {
        self.doc_mut()?.set_hover_at(to_u64(id), x, y).map_err(ui_err)
    }

    #[napi(js_name = "set_active")]
    pub fn set_active(&mut self, id: BigInt) -> Result<()> {
        self.doc_mut()?.set_active(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "scroll_metrics")]
    pub fn scroll_metrics(&mut self, id: BigInt) -> Result<Float64Array> {
        self.doc_mut()?
            .scroll_metrics(to_u64(id))
            .map(Float64Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "scroll_to")]
    pub fn scroll_to(&mut self, id: BigInt, x: f64, y: f64) -> Result<()> {
        self.doc_mut()?.scroll_to(to_u64(id), x, y).map_err(ui_err)
    }

    #[napi(js_name = "scroll_into_view")]
    pub fn scroll_into_view(
        &mut self,
        id: BigInt,
        block: String,
        inline: String,
    ) -> Result<BigUint64Array> {
        self.doc_mut()?
            .scroll_into_view(to_u64(id), &block, &inline)
            .map(BigUint64Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "scroll_by_user")]
    pub fn scroll_by_user(&mut self, id: BigInt, x: f64, y: f64) -> Result<BigUint64Array> {
        self.doc_mut()?
            .scroll_by_user(to_u64(id), x, y)
            .map(BigUint64Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "scrollbar_pointer")]
    pub fn scrollbar_pointer(&mut self, phase: String, x: f64, y: f64) -> Result<Option<BigUint64Array>> {
        self.doc_mut()?
            .scrollbar_pointer(&phase, x as f32, y as f32)
            .map(|targets| targets.map(BigUint64Array::new))
            .map_err(ui_err)
    }

    #[napi(js_name = "touch_pan_axes")]
    pub fn touch_pan_axes(&mut self, id: BigInt) -> Result<u32> {
        self.doc_mut()?
            .touch_pan_axes(to_u64(id))
            .map(u32::from)
            .map_err(ui_err)
    }

    #[napi(js_name = "focused")]
    pub fn focused(&mut self) -> Result<BigInt> {
        Ok(from_u64(self.doc_mut()?.focused()))
    }

    #[napi(js_name = "hit")]
    pub fn hit(&mut self, x: f64, y: f64) -> Result<BigInt> {
        self.doc_mut()?
            .hit(x as f32, y as f32)
            .map(from_u64)
            .map_err(ui_err)
    }

    #[napi(js_name = "input_value")]
    pub fn input_value(&self, id: BigInt) -> Result<String> {
        self.doc()?.input_value(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "select_options")]
    pub fn select_options(&self, id: BigInt) -> Result<BigUint64Array> {
        self.doc()?
            .select_options(to_u64(id))
            .map(BigUint64Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "select_index")]
    pub fn select_index(&self, id: BigInt) -> Result<i32> {
        self.doc()?.select_index(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "set_select_index")]
    pub fn set_select_index(&mut self, id: BigInt, index: i32) -> Result<()> {
        self.doc_mut()?
            .set_select_index(to_u64(id), index)
            .map_err(ui_err)
    }

    #[napi(js_name = "option_selected")]
    pub fn option_selected(&self, id: BigInt) -> Result<bool> {
        self.doc()?.option_selected(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "set_option_selected")]
    pub fn set_option_selected(&mut self, id: BigInt, selected: bool) -> Result<()> {
        self.doc_mut()?
            .set_option_selected(to_u64(id), selected)
            .map_err(ui_err)
    }

    #[napi(js_name = "select_key")]
    pub fn select_key(&mut self, id: BigInt, key: String) -> Result<bool> {
        self.doc_mut()?
            .select_key(to_u64(id), &key)
            .map_err(ui_err)
    }

    #[napi(js_name = "select_pointer")]
    pub fn select_pointer(
        &mut self,
        id: BigInt,
        x: f64,
        y: f64,
        commit: bool,
    ) -> Result<bool> {
        self.doc_mut()?
            .select_pointer(to_u64(id), x, y, commit)
            .map_err(ui_err)
    }

    #[napi(js_name = "select_close")]
    pub fn select_close(&mut self, id: BigInt) -> Result<()> {
        self.doc_mut()?.select_close(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "input_checked")]
    pub fn input_checked(&self, id: BigInt) -> Result<bool> {
        self.doc()?.input_checked(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "set_input_checked")]
    pub fn set_input_checked(&mut self, id: BigInt, checked: bool) -> Result<()> {
        self.doc_mut()?
            .set_input_checked(to_u64(id), checked)
            .map_err(ui_err)
    }

    #[napi(js_name = "radio_group")]
    pub fn radio_group(&self, id: BigInt) -> Result<BigUint64Array> {
        self.doc()?
            .radio_group(to_u64(id))
            .map(BigUint64Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "set_input_value")]
    pub fn set_input_value(&mut self, id: BigInt, value: String) -> Result<()> {
        self.doc_mut()?
            .set_input_value(to_u64(id), &value)
            .map_err(ui_err)
    }

    #[napi(js_name = "form_owner")]
    pub fn form_owner(&self, id: BigInt) -> Result<BigInt> {
        self.doc()?
            .form_owner(to_u64(id))
            .map(from_u64)
            .map_err(ui_err)
    }

    #[napi(js_name = "reset_form")]
    pub fn reset_form(&mut self, id: BigInt) -> Result<()> {
        self.doc_mut()?.reset_form(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "range_pointer")]
    pub fn range_pointer(&mut self, id: BigInt, x: f64, y: f64) -> Result<()> {
        self.doc_mut()?
            .range_pointer(to_u64(id), x, y)
            .map_err(ui_err)
    }

    #[napi(js_name = "range_key")]
    pub fn range_key(&mut self, id: BigInt, key: String) -> Result<()> {
        self.doc_mut()?.range_key(to_u64(id), &key).map_err(ui_err)
    }

    #[napi(js_name = "number_stepper_hit")]
    pub fn number_stepper_hit(&mut self, id: BigInt, x: f64, y: f64) -> Result<i32> {
        self.doc_mut()?
            .number_stepper_hit(to_u64(id), x, y)
            .map_err(ui_err)
    }

    #[napi(js_name = "number_step")]
    pub fn number_step(&mut self, id: BigInt, count: i32) -> Result<()> {
        self.doc_mut()?
            .number_step(to_u64(id), count)
            .map_err(ui_err)
    }

    #[napi(js_name = "input_step")]
    pub fn input_step(&mut self, id: BigInt, count: i32) -> Result<()> {
        self.doc_mut()?
            .input_step(to_u64(id), count)
            .map_err(ui_err)
    }

    #[napi(js_name = "input_text")]
    pub fn input_text(&self, id: BigInt) -> Result<String> {
        self.doc()?.input_text(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "set_input_text")]
    pub fn set_input_text(&mut self, id: BigInt, value: String) -> Result<bool> {
        self.doc_mut()?
            .set_input_text(to_u64(id), &value)
            .map_err(ui_err)
    }

    #[napi(js_name = "input_selection")]
    pub fn input_selection(&mut self, id: BigInt) -> Result<Uint32Array> {
        self.doc_mut()?
            .input_selection(to_u64(id))
            .map(Uint32Array::new)
            .map_err(ui_err)
    }

    #[napi(js_name = "set_input_selection")]
    pub fn set_input_selection(&mut self, id: BigInt, anchor: u32, caret: u32) -> Result<()> {
        self.doc_mut()?
            .set_input_selection(to_u64(id), anchor, caret)
            .map_err(ui_err)
    }

    #[napi(js_name = "input_bad_input")]
    pub fn input_bad_input(&self, id: BigInt) -> Result<bool> {
        self.doc()?.input_bad_input(to_u64(id)).map_err(ui_err)
    }

    #[napi(js_name = "has_detached_candidates")]
    pub fn has_detached_candidates(&self) -> Result<bool> {
        Ok(self.doc()?.has_detached_candidates())
    }

    #[napi(js_name = "collect_detached")]
    pub fn collect_detached(&mut self, retained: BigUint64Array) -> Result<u32> {
        self.doc_mut()?
            .collect_detached(retained.as_ref())
            .map(|n| n as u32)
            .map_err(ui_err)
    }

    /// Execute an `FXU1` binary UI mutation batch in a single N-API crossing.
    #[napi(js_name = "applyMutations")]
    pub fn apply_mutations(&mut self, mutation_bytes: Uint8Array) -> Result<u32> {
        let Self {
            inner,
            canvas_revisions,
            ..
        } = self;
        let doc = inner
            .as_mut()
            .ok_or_else(|| Error::from_reason("ui-disposed: NativeUiDocument has been freed"))?;
        crate::batch::ui_batch::execute_ui_mutations(
            doc,
            canvas_revisions,
            mutation_bytes.as_ref(),
            |node_id, canvas_handle, revs, d| {
                let c_arc = crate::registry::registry().canvases.get(canvas_handle)?;
                let mut c = c_arc.lock();
                let rev = c.ensure().revision();
                crate::batch::ui_batch::sync_canvas_snapshot_into_doc(
                    node_id,
                    rev,
                    || c.ensure().snapshot_straight_rgba_arc(),
                    revs,
                    d,
                )?;
                Ok(())
            },
        )
        .map_err(Error::from_reason)
    }

    #[napi(js_name = "paint")]
    pub fn paint(&mut self) -> Result<Uint8Array> {
        let bytes = self.doc_mut()?.paint().map_err(ui_err)?;
        Ok(Uint8Array::new(bytes))
    }

    /// Encodes the UI scene on the JS thread into a recycled `vello_gpu::Scene` and enqueues it
    /// fire-and-forget onto the dedicated OS render thread, where it renders inside the SAME
    /// `wgpu::CommandEncoder` and `queue.submit()` as the 3D frame (zero JS blocking stall).
    #[napi(js_name = "paint_into_kernel")]
    pub fn paint_into_kernel(
        &mut self,
        kernel: &NativeRenderKernelHandle,
        tex_id: u32,
        revision: u32,
        backdrop: Option<bool>,
    ) -> Result<bool> {
        if !self.doc()?.is_dirty() {
            return Ok(false);
        }
        let width = self.doc()?.viewport_width();
        let height = self.doc()?.viewport_height();

        if !self.use_cpu_fallback {
            if !self.vello_initialized {
                let pool = kernel.init_vello_gpu_pool(512, 512, VELLO_POOL_SLOTS)?;
                self.vello_pool = pool;
                self.vello_initialized = true;
            }
            self.drain_recycled();
            let frame = self
                .doc_mut()?
                .record_compositor_frame(backdrop.unwrap_or(false))
                .map_err(ui_err)?;
            match frame {
                forgeax_ui_blitz::compositor::CompositorFrameOutput::Clean => return Ok(false),
                forgeax_ui_blitz::compositor::CompositorFrameOutput::CompositorOnly(plan) => {
                    self.sync_window_cursor(kernel)?;
                    let wgpu_plan = crate::ui_raster_worker::convert_comp_plan_to_wgpu(&plan);
                    kernel.queue_ui_compositor_only(tex_id, revision, wgpu_plan)?;
                    return Ok(true);
                }
                forgeax_ui_blitz::compositor::CompositorFrameOutput::RasterBatches(batches) => {
                    self.sync_window_cursor(kernel)?;
                    for batch in batches {
                        self.drain_recycled();
                        let Some((mut scene, mut resources)) = self.vello_pool.pop().or_else(|| {
                            self.recycle_rx
                                .recv_timeout(std::time::Duration::from_millis(32))
                                .ok()
                        }) else {
                            return Ok(false);
                        };
                        batch.replay_into(&mut scene, &mut resources);
                        let ext_images: Vec<(u32, u64, u32, u32, Vec<u8>)> = batch
                            .bitmaps
                            .into_iter()
                            .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
                            .collect();
                        let wgpu_plan =
                            crate::ui_raster_worker::convert_comp_plan_to_wgpu(&batch.plan);
                        let wgpu_raster =
                            crate::ui_raster_worker::convert_comp_raster_plan_to_wgpu(
                                &batch.raster_plan,
                            );
                        kernel.queue_ui_compositor_raster(
                            revision,
                            forgeax_render_kernel_wgpu::PendingUiCompositorRaster {
                                tex_id,
                                plan: wgpu_plan,
                                raster: wgpu_raster,
                                scene,
                                resources,
                                ext_images,
                                canvas_textures: batch.inline_canvas_textures,
                                recycle_tx: self.recycle_tx.clone(),
                            },
                        )?;
                    }
                    return Ok(true);
                }
                forgeax_ui_blitz::compositor::CompositorFrameOutput::FallbackFullScene(dl) => {
                    let Some((mut scene, mut resources)) = self.vello_pool.pop() else {
                        return Ok(false);
                    };
                    dl.replay_into(&mut scene, &mut resources);
                    self.sync_window_cursor(kernel)?;
                    let ext_images: Vec<(u32, u64, u32, u32, Vec<u8>)> = dl
                        .images
                        .bitmaps
                        .into_iter()
                        .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
                        .collect();
                    let backdrop_blur_rects: Vec<forgeax_render_kernel_wgpu::UiBackdropBlurRect> =
                        dl.images
                            .backdrop_blur_rects
                            .into_iter()
                            .map(|r| forgeax_render_kernel_wgpu::UiBackdropBlurRect {
                                x0: r.x0,
                                y0: r.y0,
                                x1: r.x1,
                                y1: r.y1,
                                clip_x0: r.clip_x0,
                                clip_y0: r.clip_y0,
                                clip_x1: r.clip_x1,
                                clip_y1: r.clip_y1,
                                radii: r.radii,
                                std_deviation: r.std_deviation,
                                opacity: r.opacity,
                                color_matrix_rows: r.color_matrix_rows,
                            })
                            .collect();
                    kernel.queue_ui_vello_gpu(
                        tex_id,
                        revision,
                        dl.width,
                        dl.height,
                        scene,
                        resources,
                        ext_images,
                        dl.images.canvas_textures,
                        backdrop_blur_rects,
                        self.recycle_tx.clone(),
                    )?;
                    return Ok(true);
                }
            }
        }

        // Fallback CPU path (outputs premultiplied RGBA8; WGSL_KERNEL_UI_OVERLAY un-premultiplies on GPU)
        let bytes = self.doc_mut()?.paint().map_err(ui_err)?;
        self.sync_window_cursor(kernel)?;
        if bytes.is_empty() {
            return Ok(false);
        }
        kernel.upload_ui_rgba_async(tex_id, revision, width, height, bytes)?;
        Ok(true)
    }

    #[napi(js_name = "is_compositor_active")]
    pub fn is_compositor_active(&self) -> bool {
        if self.use_cpu_fallback {
            return false;
        }
        self.doc().map(|d| d.is_l2b_compositor_active()).unwrap_or(false)
    }

    #[napi(js_name = "set_compositor_enabled")]
    pub fn set_compositor_enabled(&mut self, enabled: bool) -> Result<()> {
        self.doc_mut()?.set_l2b_compositor_enabled(enabled);
        Ok(())
    }

    #[napi(js_name = "set_compositor_layer_budget")]
    pub fn set_compositor_layer_budget(&mut self, max_layers: u32, max_vram_bytes: u32) -> Result<()> {
        self.doc_mut()?.set_compositor_layer_budget(max_layers as usize, max_vram_bytes as usize);
        Ok(())
    }

    #[napi(js_name = "paint_backend")]
    pub fn paint_backend(&self) -> String {
        if self.use_cpu_fallback {
            "vello_cpu".to_string()
        } else {
            "vello_gpu".to_string()
        }
    }

    /// Returns `[resolveUs, paintSceneUs, uploadedImageBytes, imageCount, dirtyPaints]`
    /// from the most recent `paint_into_kernel` execution for real-hardware HUD profiling.
    #[napi(js_name = "paint_profile")]
    pub fn paint_profile(&self) -> Result<Float64Array> {
        let p = self.doc()?.last_paint_profile();
        Ok(Float64Array::new(vec![
            p.resolve_us as f64,
            p.paint_scene_us as f64,
            p.uploaded_image_bytes as f64,
            p.image_count as f64,
            p.dirty_paints as f64,
            p.paint_attempts as f64,
        ]))
    }

    #[napi(js_name = "needs_clock_tick")]
    pub fn needs_clock_tick(&self) -> Result<bool> {
        Ok(self.doc()?.needs_clock_tick())
    }

    #[napi(js_name = "next_animation_wake_ms")]
    pub fn next_animation_wake_ms(&self) -> Result<f64> {
        Ok(self.doc()?.next_animation_wake_ms())
    }

    #[napi(js_name = "reset_gpu_image_cache")]
    pub fn reset_gpu_image_cache(&mut self) -> Result<()> {
        self.doc_mut()?.reset_gpu_image_cache();
        Ok(())
    }
}
