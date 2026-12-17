//! `FXC2` binary command-stream executor for `forgeax_ui_blitz::Canvas2D`.
//! Compresses 49 stateful/path/draw Canvas2D operations into a single FFI crossing.

#[cfg(feature = "canvas2d")]
use crate::abi_generated::*;
#[cfg(feature = "canvas2d")]
use crate::batch::ByteCursor;
#[cfg(feature = "canvas2d")]
use forgeax_ui_blitz::Canvas2D;

#[cfg(feature = "canvas2d")]
pub fn execute_canvas2d_batch<F>(
    canvas: &mut Canvas2D,
    bytes: &[u8],
    mut resolve_canvas: F,
) -> Result<u64, String>
where
    F: FnMut(u64, &mut dyn FnMut(&mut Canvas2D)) -> Result<(), String>,
{
    if bytes.is_empty() {
        return Ok(canvas.revision());
    }
    let mut cur = ByteCursor::new(bytes);
    let magic = cur.read_fixed4()?;
    if magic != CANVAS2D_BATCH_MAGIC {
        return Err(format!("invalid Canvas2D batch magic: {magic:?}"));
    }
    let version = cur.read_u8()?;
    if version != CANVAS2D_BATCH_VERSION {
        return Err(format!("unsupported Canvas2D batch version: {version}"));
    }
    let op_count = cur.read_u32()?;
    for _ in 0..op_count {
        let op = cur.read_u8()?;
        match op {
            CANVAS2D_OP_SAVE => canvas.save(),
            CANVAS2D_OP_RESTORE => canvas.restore(),
            CANVAS2D_OP_SET_TRANSFORM => {
                let (a, b, c, d, e, f) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.set_transform(a, b, c, d, e, f);
            }
            CANVAS2D_OP_RESET_TRANSFORM => canvas.reset_transform(),
            CANVAS2D_OP_TRANSFORM => {
                let (a, b, c, d, e, f) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.transform(a, b, c, d, e, f);
            }
            CANVAS2D_OP_TRANSLATE => {
                let (x, y) = (cur.read_f64()?, cur.read_f64()?);
                canvas.translate(x, y);
            }
            CANVAS2D_OP_ROTATE => {
                let angle = cur.read_f64()?;
                canvas.rotate(angle);
            }
            CANVAS2D_OP_SCALE => {
                let (sx, sy) = (cur.read_f64()?, cur.read_f64()?);
                canvas.scale(sx, sy);
            }
            CANVAS2D_OP_SET_GLOBAL_ALPHA => {
                let alpha = cur.read_f64()?;
                canvas.set_global_alpha(alpha);
            }
            CANVAS2D_OP_SET_GLOBAL_COMPOSITE_OPERATION => {
                let s = cur.read_str()?;
                canvas.set_global_composite_operation(s);
            }
            CANVAS2D_OP_SET_FILL_COLOR => {
                let s = cur.read_str()?;
                canvas.set_fill_color_css(s);
            }
            CANVAS2D_OP_SET_STROKE_COLOR => {
                let s = cur.read_str()?;
                canvas.set_stroke_color_css(s);
            }
            CANVAS2D_OP_SET_FILL_LINEAR_GRADIENT => {
                let (x0, y0, x1, y1) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                let offsets = cur.read_f64_vec()?;
                let colors = cur.read_string_vec()?;
                canvas.set_fill_linear_gradient(x0, y0, x1, y1, &offsets, &colors);
            }
            CANVAS2D_OP_SET_STROKE_LINEAR_GRADIENT => {
                let (x0, y0, x1, y1) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                let offsets = cur.read_f64_vec()?;
                let colors = cur.read_string_vec()?;
                canvas.set_stroke_linear_gradient(x0, y0, x1, y1, &offsets, &colors);
            }
            CANVAS2D_OP_SET_FILL_RADIAL_GRADIENT => {
                let (x0, y0, r0, x1, y1, r1) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                let offsets = cur.read_f64_vec()?;
                let colors = cur.read_string_vec()?;
                canvas.set_fill_radial_gradient(x0, y0, r0, x1, y1, r1, &offsets, &colors);
            }
            CANVAS2D_OP_SET_STROKE_RADIAL_GRADIENT => {
                let (x0, y0, r0, x1, y1, r1) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                let offsets = cur.read_f64_vec()?;
                let colors = cur.read_string_vec()?;
                canvas.set_stroke_radial_gradient(x0, y0, r0, x1, y1, r1, &offsets, &colors);
            }
            CANVAS2D_OP_SET_LINE_WIDTH => canvas.set_line_width(cur.read_f64()?),
            CANVAS2D_OP_SET_LINE_CAP => canvas.set_line_cap(cur.read_str()?),
            CANVAS2D_OP_SET_LINE_JOIN => canvas.set_line_join(cur.read_str()?),
            CANVAS2D_OP_SET_MITER_LIMIT => canvas.set_miter_limit(cur.read_f64()?),
            CANVAS2D_OP_SET_LINE_DASH => {
                let dashes = cur.read_f64_vec()?;
                canvas.set_line_dash(&dashes);
            }
            CANVAS2D_OP_SET_LINE_DASH_OFFSET => canvas.set_line_dash_offset(cur.read_f64()?),
            CANVAS2D_OP_SET_FONT => canvas.set_font(cur.read_str()?),
            CANVAS2D_OP_SET_TEXT_ALIGN => canvas.set_text_align(cur.read_str()?),
            CANVAS2D_OP_SET_TEXT_BASELINE => canvas.set_text_baseline(cur.read_str()?),
            CANVAS2D_OP_BEGIN_PATH => canvas.begin_path(),
            CANVAS2D_OP_PUSH_PATH => canvas.push_path(),
            CANVAS2D_OP_POP_PATH => canvas.pop_path(),
            CANVAS2D_OP_CLOSE_PATH => canvas.close_path(),
            CANVAS2D_OP_MOVE_TO => {
                let (x, y) = (cur.read_f64()?, cur.read_f64()?);
                canvas.move_to(x, y);
            }
            CANVAS2D_OP_LINE_TO => {
                let (x, y) = (cur.read_f64()?, cur.read_f64()?);
                canvas.line_to(x, y);
            }
            CANVAS2D_OP_QUADRATIC_CURVE_TO => {
                let (cpx, cpy, x, y) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.quadratic_curve_to(cpx, cpy, x, y);
            }
            CANVAS2D_OP_BEZIER_CURVE_TO => {
                let (cp1x, cp1y, cp2x, cp2y, x, y) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.bezier_curve_to(cp1x, cp1y, cp2x, cp2y, x, y);
            }
            CANVAS2D_OP_RECT => {
                let (x, y, w, h) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.rect(x, y, w, h);
            }
            CANVAS2D_OP_ROUND_RECT => {
                let (x, y, w, h, r) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.round_rect(x, y, w, h, r);
            }
            CANVAS2D_OP_ARC => {
                let (cx, cy, r, start, end, ccw) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_bool()?,
                );
                canvas.arc(cx, cy, r, start, end, ccw);
            }
            CANVAS2D_OP_ELLIPSE => {
                let (cx, cy, rx, ry, rot, start, end, ccw) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_bool()?,
                );
                canvas.ellipse(cx, cy, rx, ry, rot, start, end, ccw);
            }
            CANVAS2D_OP_ARC_TO => {
                let (x1, y1, x2, y2, r) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.arc_to(x1, y1, x2, y2, r);
            }
            CANVAS2D_OP_CLEAR_RECT => {
                let (x, y, w, h) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.clear_rect(x, y, w, h);
            }
            CANVAS2D_OP_FILL_RECT => {
                let (x, y, w, h) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.fill_rect(x, y, w, h);
            }
            CANVAS2D_OP_STROKE_RECT => {
                let (x, y, w, h) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.stroke_rect(x, y, w, h);
            }
            CANVAS2D_OP_FILL => canvas.fill(cur.read_bool()?),
            CANVAS2D_OP_STROKE => canvas.stroke(),
            CANVAS2D_OP_CLIP => canvas.clip(cur.read_bool()?),
            CANVAS2D_OP_FILL_TEXT => {
                let text = cur.read_str()?;
                let x = cur.read_f64()?;
                let y = cur.read_f64()?;
                let has_max = cur.read_bool()?;
                let max_width = if has_max { Some(cur.read_f64()?) } else { None };
                canvas.fill_text(text, x, y, max_width);
            }
            CANVAS2D_OP_STROKE_TEXT => {
                let text = cur.read_str()?;
                let x = cur.read_f64()?;
                let y = cur.read_f64()?;
                let has_max = cur.read_bool()?;
                let max_width = if has_max { Some(cur.read_f64()?) } else { None };
                canvas.stroke_text(text, x, y, max_width);
            }
            CANVAS2D_OP_DRAW_IMAGE_CANVAS => {
                let src_handle = cur.read_u64()?;
                let (sx, sy, sw, sh, dx, dy, dw, dh) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                resolve_canvas(src_handle, &mut |src| {
                    canvas.draw_image_canvas(src, sx, sy, sw, sh, dx, dy, dw, dh);
                })?;
            }
            CANVAS2D_OP_DRAW_IMAGE_RGBA => {
                let img_w = cur.read_u32()?;
                let img_h = cur.read_u32()?;
                let rgba = cur.read_bytes()?;
                let (sx, sy, sw, sh, dx, dy, dw, dh) = (
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                    cur.read_f64()?,
                );
                canvas.draw_image_rgba(rgba, img_w, img_h, sx, sy, sw, sh, dx, dy, dw, dh);
            }
            CANVAS2D_OP_RESIZE => {
                let (w, h) = (cur.read_u32()?, cur.read_u32()?);
                canvas.resize(w, h);
            }
            other => return Err(format!("unknown Canvas2D batch opcode: {other}")),
        }
    }
    Ok(canvas.revision())
}
