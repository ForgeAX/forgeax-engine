//! Node-API (napi-rs v3) wrapper around `forgeax_ui_blitz::Canvas2D`.
//! Provides a unified native Canvas2D rasterizer across macOS, Windows, Android, and iOS
//! with zero external canvas dependencies and zero-copy handoff into `NativeUiDocument`.

use super::NativeRenderKernelHandle;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use forgeax_ui_blitz::Canvas2D;
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::sync::Arc;

#[napi]
pub struct NativeCanvas2D {
    inner: Canvas2D,
}

impl NativeCanvas2D {
    pub(crate) fn snapshot_straight_rgba_arc(&mut self) -> (u32, u32, u64, Arc<Vec<u8>>) {
        self.inner.snapshot_straight_rgba_arc()
    }

    pub(crate) fn current_revision(&self) -> u64 {
        self.inner.revision()
    }
}

#[napi]
impl NativeCanvas2D {
    #[napi(constructor)]
    pub fn new(width: u32, height: u32) -> Self {
        Self {
            inner: Canvas2D::new(width, height),
        }
    }

    #[napi(getter)]
    pub fn width(&self) -> u32 {
        self.inner.width()
    }

    #[napi(getter)]
    pub fn height(&self) -> u32 {
        self.inner.height()
    }

    #[napi(js_name = "revision")]
    pub fn revision(&self) -> f64 {
        self.inner.revision() as f64
    }

    #[napi(js_name = "resize")]
    pub fn resize(&mut self, width: u32, height: u32) {
        self.inner.resize(width, height);
    }

    #[napi(js_name = "save")]
    pub fn save(&mut self) {
        self.inner.save();
    }

    #[napi(js_name = "restore")]
    pub fn restore(&mut self) {
        self.inner.restore();
    }

    #[napi(js_name = "setTransform")]
    pub fn set_transform(&mut self, a: f64, b: f64, c: f64, d: f64, e: f64, f: f64) {
        self.inner.set_transform(a, b, c, d, e, f);
    }

    #[napi(js_name = "resetTransform")]
    pub fn reset_transform(&mut self) {
        self.inner.reset_transform();
    }

    #[napi(js_name = "transform")]
    pub fn transform(&mut self, a: f64, b: f64, c: f64, d: f64, e: f64, f: f64) {
        self.inner.transform(a, b, c, d, e, f);
    }

    #[napi(js_name = "translate")]
    pub fn translate(&mut self, x: f64, y: f64) {
        self.inner.translate(x, y);
    }

    #[napi(js_name = "rotate")]
    pub fn rotate(&mut self, angle: f64) {
        self.inner.rotate(angle);
    }

    #[napi(js_name = "scale")]
    pub fn scale(&mut self, sx: f64, sy: f64) {
        self.inner.scale(sx, sy);
    }

    #[napi(js_name = "setGlobalAlpha")]
    pub fn set_global_alpha(&mut self, alpha: f64) {
        self.inner.set_global_alpha(alpha);
    }

    #[napi(js_name = "setGlobalCompositeOperation")]
    pub fn set_global_composite_operation(&mut self, op: String) {
        self.inner.set_global_composite_operation(&op);
    }

    #[napi(js_name = "setFillColor")]
    pub fn set_fill_color(&mut self, css: String) {
        self.inner.set_fill_color_css(&css);
    }

    #[napi(js_name = "setStrokeColor")]
    pub fn set_stroke_color(&mut self, css: String) {
        self.inner.set_stroke_color_css(&css);
    }

    #[napi(js_name = "setFillLinearGradient")]
    pub fn set_fill_linear_gradient(
        &mut self,
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        offsets: Vec<f64>,
        colors: Vec<String>,
    ) {
        self.inner
            .set_fill_linear_gradient(x0, y0, x1, y1, &offsets, &colors);
    }

    #[napi(js_name = "setStrokeLinearGradient")]
    pub fn set_stroke_linear_gradient(
        &mut self,
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        offsets: Vec<f64>,
        colors: Vec<String>,
    ) {
        self.inner
            .set_stroke_linear_gradient(x0, y0, x1, y1, &offsets, &colors);
    }

    #[napi(js_name = "setFillRadialGradient")]
    #[allow(clippy::too_many_arguments)]
    pub fn set_fill_radial_gradient(
        &mut self,
        x0: f64,
        y0: f64,
        r0: f64,
        x1: f64,
        y1: f64,
        r1: f64,
        offsets: Vec<f64>,
        colors: Vec<String>,
    ) {
        self.inner
            .set_fill_radial_gradient(x0, y0, r0, x1, y1, r1, &offsets, &colors);
    }

    #[napi(js_name = "setStrokeRadialGradient")]
    #[allow(clippy::too_many_arguments)]
    pub fn set_stroke_radial_gradient(
        &mut self,
        x0: f64,
        y0: f64,
        r0: f64,
        x1: f64,
        y1: f64,
        r1: f64,
        offsets: Vec<f64>,
        colors: Vec<String>,
    ) {
        self.inner
            .set_stroke_radial_gradient(x0, y0, r0, x1, y1, r1, &offsets, &colors);
    }

    #[napi(js_name = "setLineWidth")]
    pub fn set_line_width(&mut self, w: f64) {
        self.inner.set_line_width(w);
    }

    #[napi(js_name = "setLineCap")]
    pub fn set_line_cap(&mut self, cap: String) {
        self.inner.set_line_cap(&cap);
    }

    #[napi(js_name = "setLineJoin")]
    pub fn set_line_join(&mut self, join: String) {
        self.inner.set_line_join(&join);
    }

    #[napi(js_name = "setMiterLimit")]
    pub fn set_miter_limit(&mut self, limit: f64) {
        self.inner.set_miter_limit(limit);
    }

    #[napi(js_name = "setLineDash")]
    pub fn set_line_dash(&mut self, dashes: Vec<f64>) {
        self.inner.set_line_dash(&dashes);
    }

    #[napi(js_name = "setLineDashOffset")]
    pub fn set_line_dash_offset(&mut self, offset: f64) {
        self.inner.set_line_dash_offset(offset);
    }

    #[napi(js_name = "setFont")]
    pub fn set_font(&mut self, font: String) {
        self.inner.set_font(&font);
    }

    #[napi(js_name = "setTextAlign")]
    pub fn set_text_align(&mut self, align: String) {
        self.inner.set_text_align(&align);
    }

    #[napi(js_name = "setTextBaseline")]
    pub fn set_text_baseline(&mut self, baseline: String) {
        self.inner.set_text_baseline(&baseline);
    }

    #[napi(js_name = "beginPath")]
    pub fn begin_path(&mut self) {
        self.inner.begin_path();
    }

    #[napi(js_name = "pushPath")]
    pub fn push_path(&mut self) {
        self.inner.push_path();
    }

    #[napi(js_name = "popPath")]
    pub fn pop_path(&mut self) {
        self.inner.pop_path();
    }

    #[napi(js_name = "closePath")]
    pub fn close_path(&mut self) {
        self.inner.close_path();
    }

    #[napi(js_name = "moveTo")]
    pub fn move_to(&mut self, x: f64, y: f64) {
        self.inner.move_to(x, y);
    }

    #[napi(js_name = "lineTo")]
    pub fn line_to(&mut self, x: f64, y: f64) {
        self.inner.line_to(x, y);
    }

    #[napi(js_name = "quadraticCurveTo")]
    pub fn quadratic_curve_to(&mut self, cpx: f64, cpy: f64, x: f64, y: f64) {
        self.inner.quadratic_curve_to(cpx, cpy, x, y);
    }

    #[napi(js_name = "bezierCurveTo")]
    pub fn bezier_curve_to(
        &mut self,
        cp1x: f64,
        cp1y: f64,
        cp2x: f64,
        cp2y: f64,
        x: f64,
        y: f64,
    ) {
        self.inner.bezier_curve_to(cp1x, cp1y, cp2x, cp2y, x, y);
    }

    #[napi(js_name = "rect")]
    pub fn rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        self.inner.rect(x, y, w, h);
    }

    #[napi(js_name = "roundRect")]
    pub fn round_rect(&mut self, x: f64, y: f64, w: f64, h: f64, r: f64) {
        self.inner.round_rect(x, y, w, h, r);
    }

    #[napi(js_name = "arc")]
    pub fn arc(&mut self, cx: f64, cy: f64, radius: f64, start: f64, end: f64, ccw: bool) {
        self.inner.arc(cx, cy, radius, start, end, ccw);
    }

    #[napi(js_name = "ellipse")]
    #[allow(clippy::too_many_arguments)]
    pub fn ellipse(
        &mut self,
        cx: f64,
        cy: f64,
        rx: f64,
        ry: f64,
        rotation: f64,
        start: f64,
        end: f64,
        ccw: bool,
    ) {
        self.inner
            .ellipse(cx, cy, rx, ry, rotation, start, end, ccw);
    }

    #[napi(js_name = "arcTo")]
    pub fn arc_to(&mut self, x1: f64, y1: f64, x2: f64, y2: f64, radius: f64) {
        self.inner.arc_to(x1, y1, x2, y2, radius);
    }

    #[napi(js_name = "clearRect")]
    pub fn clear_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        self.inner.clear_rect(x, y, w, h);
    }

    #[napi(js_name = "fillRect")]
    pub fn fill_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        self.inner.fill_rect(x, y, w, h);
    }

    #[napi(js_name = "strokeRect")]
    pub fn stroke_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        self.inner.stroke_rect(x, y, w, h);
    }

    #[napi(js_name = "fill")]
    pub fn fill(&mut self, even_odd: Option<bool>) {
        self.inner.fill(even_odd.unwrap_or(false));
    }

    #[napi(js_name = "stroke")]
    pub fn stroke(&mut self) {
        self.inner.stroke();
    }

    #[napi(js_name = "clip")]
    pub fn clip(&mut self, even_odd: Option<bool>) {
        self.inner.clip(even_odd.unwrap_or(false));
    }

    #[napi(js_name = "drawImageCanvas")]
    #[allow(clippy::too_many_arguments)]
    pub fn draw_image_canvas(
        &mut self,
        src: &mut NativeCanvas2D,
        sx: f64,
        sy: f64,
        sw: f64,
        sh: f64,
        dx: f64,
        dy: f64,
        dw: f64,
        dh: f64,
    ) {
        self.inner
            .draw_image_canvas(&mut src.inner, sx, sy, sw, sh, dx, dy, dw, dh);
    }

    #[napi(js_name = "drawImageRgba")]
    #[allow(clippy::too_many_arguments)]
    pub fn draw_image_rgba(
        &mut self,
        rgba: Uint8Array,
        img_w: u32,
        img_h: u32,
        sx: f64,
        sy: f64,
        sw: f64,
        sh: f64,
        dx: f64,
        dy: f64,
        dw: f64,
        dh: f64,
    ) {
        self.inner
            .draw_image_rgba(rgba.as_ref(), img_w, img_h, sx, sy, sw, sh, dx, dy, dw, dh);
    }

    #[napi(js_name = "measureText")]
    pub fn measure_text(&mut self, text: String) -> f64 {
        self.inner.measure_text(&text)
    }

    #[napi(js_name = "fillText")]
    pub fn fill_text(&mut self, text: String, x: f64, y: f64, max_width: Option<f64>) {
        self.inner.fill_text(&text, x, y, max_width);
    }

    #[napi(js_name = "strokeText")]
    pub fn stroke_text(&mut self, text: String, x: f64, y: f64, max_width: Option<f64>) {
        self.inner.stroke_text(&text, x, y, max_width);
    }

    #[napi(js_name = "getImageData")]
    pub fn get_image_data(&mut self, sx: i32, sy: i32, sw: u32, sh: u32) -> Buffer {
        Buffer::from(self.inner.get_image_data(sx, sy, sw, sh))
    }

    #[napi(js_name = "encodePngDataUrl")]
    pub fn encode_png_data_url(&mut self) -> Result<String> {
        let (width, height, _, pixels) = self.snapshot_straight_rgba_arc();
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(pixels.as_slice(), width, height, ExtendedColorType::Rgba8)
            .map_err(|error| Error::from_reason(format!("Canvas PNG encoding failed: {error}")))?;
        let mut url = String::from("data:image/png;base64,");
        STANDARD.encode_string(&png, &mut url);
        Ok(url)
    }

    #[napi(js_name = "putImageData")]
    pub fn put_image_data(&mut self, rgba: Uint8Array, w: u32, h: u32, dx: i32, dy: i32) {
        self.inner.put_image_data(rgba.as_ref(), w, h, dx, dy);
    }

    /// Directly rasterizes and uploads this canvas to a RenderKernel `DynamicTexture` when its
    /// revision has advanced, bypassing Blitz DOM dirtying, Stylo, Taffy, and full-screen vello_gpu.
    /// Returns the revision now resident in the kernel texture.
    /// Execute an `FXC2` binary Canvas2D command batch in a single N-API crossing.
    #[napi(js_name = "flushCommands")]
    pub fn flush_commands(&mut self, cmd_bytes: Uint8Array) -> Result<f64> {
        let rev = crate::batch::canvas2d_batch::execute_canvas2d_batch(
            &mut self.inner,
            cmd_bytes.as_ref(),
            |src_handle, f| {
                let src_arc = crate::registry::registry().canvases.get(src_handle)?;
                let mut src = src_arc.lock();
                f(&mut src.inner);
                Ok(())
            },
        )
        .map_err(Error::from_reason)?;
        Ok(rev as f64)
    }

    #[napi(js_name = "uploadToKernel")]
    pub fn upload_to_kernel(
        &mut self,
        kernel: &NativeRenderKernelHandle,
        tex_id: u32,
        revision: u32,
        last_uploaded_rev: f64,
    ) -> Result<f64> {
        let cur_rev = self.inner.revision();
        if (cur_rev as f64) == last_uploaded_rev {
            return Ok(last_uploaded_rev);
        }
        let (w, h, snap_rev, bytes) = self.inner.snapshot_premultiplied_rgba();
        kernel.upload_ui_rgba_async(tex_id, revision, w, h, bytes)?;
        Ok(snap_rev as f64)
    }
}
