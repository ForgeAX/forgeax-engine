//! Zero-copy C-ABI WASM exports for full-contract live-handle booleans
//! (`mk_mesh_boolean_op_full`) and face extraction (`mk_mesh_extract_faces`).
//!
//! Status convention for `mk_mesh_boolean_op_full`:
//! - `0`: succeeded; `target_handle` is updated in place and UTF-8 report JSON
//!   (including `names`) is stored in `rt.last_blob` (and mirrored into `out_ptr`
//!   when `out_ptr != 0 && out_len != 0`).
//! - `1`: structured `ModelingError` JSON in `rt.last_blob` (and mirrored into
//!   `out_ptr` when provided); `target_handle` is left untouched.
//! - `< 0`: kernel/FFI error in `rt.last_error_*`; `target_handle` is untouched.

use forgeax_modeling_kernel::arena::Handle;
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::ops::boolean_full::{boolean_op_full_json, extract_faces_mesh};
use forgeax_modeling_kernel::uv::fxem::FxemNames;

use super::{kernel_status, RT};

#[inline]
unsafe fn read_u8_slice<'a>(ptr: u32, len: u32) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u8, len as usize)
    }
}

#[inline]
unsafe fn read_u32_slice<'a>(ptr: u32, len: u32) -> &'a [u32] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u32, len as usize)
    }
}

#[inline]
unsafe fn write_out_buffer(out_ptr: u32, out_len: u32, data: &[u8]) {
    if out_ptr == 0 || out_len == 0 || data.is_empty() {
        return;
    }
    let copy_len = data.len().min(out_len as usize);
    let dst = std::slice::from_raw_parts_mut(out_ptr as *mut u8, copy_len);
    dst.copy_from_slice(&data[..copy_len]);
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn format_string_array(items: &[String]) -> String {
    let parts: Vec<String> = items.iter().map(|s| json_escape(s)).collect();
    format!("[{}]", parts.join(","))
}

fn serialize_fxem_names(names: &FxemNames) -> Vec<u8> {
    format!(
        "{{\"tags\":{},\"labels\":{},\"roles\":{},\"materials\":{},\"tagWords\":{}}}",
        format_string_array(&names.tags),
        format_string_array(&names.labels),
        format_string_array(&names.roles),
        format_string_array(&names.materials),
        names.tag_words,
    )
    .into_bytes()
}

/// Run the full-contract boolean operator directly on live `EditMesh` handles with zero FXEM
/// roundtrip. Pass `operand_handle == 0` together with `"operandFaces": [...]` in `options_json`
/// for `FaceSelector` subsets on `target_handle`.
#[no_mangle]
pub extern "C" fn mk_mesh_boolean_op_full(
    target_handle: u64,
    operand_handle: u64,
    options_json_ptr: u32,
    options_json_len: u32,
    out_ptr: u32,
    out_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let options_str = if options_json_len == 0 {
            "{}"
        } else {
            let bytes = unsafe { read_u8_slice(options_json_ptr, options_json_len) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
        };

        let mut work_target = rt.mesh(target_handle)?.clone();
        let result = {
            let operand = if operand_handle == 0 {
                None
            } else {
                Some(rt.mesh(operand_handle)?)
            };
            boolean_op_full_json(&mut work_target, operand, options_str)
        };

        match result {
            Ok(json) => {
                *rt.mesh_mut(target_handle)? = work_target;
                let blob = json.into_bytes();
                unsafe { write_out_buffer(out_ptr, out_len, &blob) };
                rt.last_blob = blob;
                Ok(0)
            }
            Err(err) => {
                let blob = err.to_json().into_bytes();
                unsafe { write_out_buffer(out_ptr, out_len, &blob) };
                rt.last_blob = blob;
                Ok(1)
            }
        }
    })
}

/// Extract selected faces (with attributes, corner channels, edge flags, and name tables)
/// from `source_handle` into a newly allocated `EditMesh` handle.
/// Returns the new handle (`> 0`) with its `FxemNames` JSON stored in `rt.last_blob`,
/// or `0` on failure (inspect `mk_last_error_*`).
#[no_mangle]
pub extern "C" fn mk_mesh_extract_faces(
    source_handle: u64,
    faces_ptr: u32,
    faces_len: u32,
) -> u64 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        let faces = unsafe { read_u32_slice(faces_ptr, faces_len) };
        let Some(source) = rt.meshes.get(Handle(source_handle)) else {
            rt.set_error(KernelError::invalid_handle());
            return 0;
        };
        let extracted = extract_faces_mesh(source, faces);
        let names = FxemNames::from_mesh(&extracted);
        rt.last_blob = serialize_fxem_names(&names);
        rt.meshes.insert(extracted).0
    })
}
