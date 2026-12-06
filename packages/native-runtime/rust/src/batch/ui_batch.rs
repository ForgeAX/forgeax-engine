//! `FXU1` binary mutation-buffer executor for `forgeax_ui_blitz::UiDocument`.
//! Batches high-frequency DOM/style/input/canvas-sync writes into a single FFI crossing.

#[cfg(feature = "ui")]
use crate::abi_generated::*;
#[cfg(feature = "ui")]
use crate::batch::ByteCursor;
#[cfg(feature = "ui")]
use forgeax_ui_blitz::UiDocument;
#[cfg(feature = "ui")]
use std::collections::HashMap;
#[cfg(feature = "ui")]
use std::sync::Arc;

#[cfg(feature = "ui")]
pub fn execute_ui_mutations<F>(
    doc: &mut UiDocument,
    canvas_revisions: &mut HashMap<u64, u64>,
    bytes: &[u8],
    mut sync_canvas_by_handle: F,
) -> Result<u32, String>
where
    F: FnMut(u64, u64, &mut HashMap<u64, u64>, &mut UiDocument) -> Result<(), String>,
{
    if bytes.is_empty() {
        return Ok(0);
    }
    let mut cur = ByteCursor::new(bytes);
    let magic = cur.read_fixed4()?;
    if magic != UI_BATCH_MAGIC {
        return Err(format!("invalid UI mutation batch magic: {magic:?}"));
    }
    let version = cur.read_u8()?;
    if version != UI_BATCH_VERSION {
        return Err(format!("unsupported UI mutation batch version: {version}"));
    }
    let op_count = cur.read_u32()?;
    for _ in 0..op_count {
        let op = cur.read_u8()?;
        match op {
            UI_OP_SET_ATTRIBUTE => {
                let id = cur.read_u64()?;
                let attr = cur.read_str()?;
                let val = cur.read_str()?;
                doc.set_attribute(id, attr, Some(val.to_owned()))?;
            }
            UI_OP_REMOVE_ATTRIBUTE => {
                let id = cur.read_u64()?;
                let attr = cur.read_str()?;
                doc.set_attribute(id, attr, None)?;
            }
            UI_OP_INSERT => {
                let parent = cur.read_u64()?;
                let child = cur.read_u64()?;
                let before = cur.read_u64()?;
                doc.insert(parent, child, before)?;
            }
            UI_OP_REMOVE => {
                let id = cur.read_u64()?;
                canvas_revisions.remove(&id);
                doc.remove(id)?;
            }
            UI_OP_SET_TEXT_CONTENT => {
                let id = cur.read_u64()?;
                let text = cur.read_str()?;
                doc.set_text_content(id, text)?;
            }
            UI_OP_SET_INNER_HTML => {
                let id = cur.read_u64()?;
                let html = cur.read_str()?;
                doc.set_inner_html(id, html)?;
            }
            UI_OP_SET_STYLE => {
                let id = cur.read_u64()?;
                let prop = cur.read_str()?;
                let val = cur.read_str()?;
                let priority = cur.read_str()?;
                doc.set_style(id, prop, val, priority)?;
            }
            UI_OP_SET_VIEWPORT => {
                let w = cur.read_u32()?;
                let h = cur.read_u32()?;
                let scale = cur.read_f64()?;
                doc.set_viewport(w, h, scale as f32)?;
            }
            UI_OP_SET_SAFE_AREA_INSETS => {
                let top = cur.read_f64()? as f32;
                let right = cur.read_f64()? as f32;
                let bottom = cur.read_f64()? as f32;
                let left = cur.read_f64()? as f32;
                doc.set_safe_area_insets(top, right, bottom, left)?;
            }
            UI_OP_SET_REDUCED_MOTION => {
                let reduce = cur.read_bool()?;
                doc.set_reduced_motion(reduce);
            }
            UI_OP_SET_TIME => {
                let time_ms = cur.read_f64()?;
                doc.set_time(time_ms)?;
            }
            UI_OP_FOCUS => {
                let id = cur.read_u64()?;
                let by_pointer = cur.read_bool()?;
                doc.focus(id, by_pointer)?;
            }
            UI_OP_SET_HOVER => {
                let id = cur.read_u64()?;
                doc.set_hover(id)?;
            }
            UI_OP_SET_HOVER_AT => {
                let id = cur.read_u64()?;
                let x = cur.read_f64()?;
                let y = cur.read_f64()?;
                doc.set_hover_at(id, x, y)?;
            }
            UI_OP_SET_ACTIVE => {
                let id = cur.read_u64()?;
                doc.set_active(id)?;
            }
            UI_OP_SCROLL_TO => {
                let id = cur.read_u64()?;
                let x = cur.read_f64()?;
                let y = cur.read_f64()?;
                doc.scroll_to(id, x, y)?;
            }
            UI_OP_SET_SELECT_INDEX => {
                let id = cur.read_u64()?;
                let index = cur.read_i32()?;
                doc.set_select_index(id, index)?;
            }
            UI_OP_SET_OPTION_SELECTED => {
                let id = cur.read_u64()?;
                let selected = cur.read_bool()?;
                doc.set_option_selected(id, selected)?;
            }
            UI_OP_SET_INPUT_CHECKED => {
                let id = cur.read_u64()?;
                let checked = cur.read_bool()?;
                doc.set_input_checked(id, checked)?;
            }
            UI_OP_SET_INPUT_VALUE => {
                let id = cur.read_u64()?;
                let val = cur.read_str()?;
                doc.set_input_value(id, val)?;
            }
            UI_OP_SET_INPUT_TEXT => {
                let id = cur.read_u64()?;
                let val = cur.read_str()?;
                let _ = doc.set_input_text(id, val)?;
            }
            UI_OP_SET_INPUT_SELECTION => {
                let id = cur.read_u64()?;
                let anchor = cur.read_u32()?;
                let caret = cur.read_u32()?;
                doc.set_input_selection(id, anchor, caret)?;
            }
            UI_OP_SET_CANVAS_LAYER_PROMOTED => {
                let id = cur.read_u64()?;
                let promoted = cur.read_bool()?;
                if promoted {
                    canvas_revisions.remove(&id);
                }
                doc.set_canvas_layer_promoted(id, promoted)?;
            }
            UI_OP_SET_CANVAS_TEXTURE => {
                let id = cur.read_u64()?;
                let texture = cur.read_u32()?;
                let width = cur.read_u32()?;
                let height = cur.read_u32()?;
                doc.set_canvas_texture(id, texture, width, height)?;
            }
            UI_OP_SYNC_CANVAS_NODE => {
                let node_id = cur.read_u64()?;
                let canvas_handle = cur.read_u64()?;
                sync_canvas_by_handle(node_id, canvas_handle, canvas_revisions, doc)?;
            }
            other => return Err(format!("unknown UI batch opcode: {other}")),
        }
    }
    Ok(op_count)
}

#[cfg(feature = "ui")]
pub fn sync_canvas_snapshot_into_doc(
    node_id: u64,
    rev: u64,
    snapshot: impl FnOnce() -> (u32, u32, u64, Arc<Vec<u8>>),
    canvas_revisions: &mut HashMap<u64, u64>,
    doc: &mut UiDocument,
) -> Result<bool, String> {
    if canvas_revisions.get(&node_id).copied() == Some(rev) {
        return Ok(false);
    }
    let (w, h, snap_rev, arc) = snapshot();
    doc.set_canvas_image_arc(node_id, w, h, arc)?;
    canvas_revisions.insert(node_id, snap_rev);
    Ok(true)
}
