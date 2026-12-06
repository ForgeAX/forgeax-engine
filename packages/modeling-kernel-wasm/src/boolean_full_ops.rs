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

use crate::ffi::{input_slice, output_slice, quote_control_json};
use forgeax_modeling_kernel::arena::Handle;
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::ops::boolean_full::{boolean_op_full_json, extract_faces_mesh};
use forgeax_modeling_kernel::uv::fxem::FxemNames;

use super::{kernel_status, RT};

#[inline]
unsafe fn write_out_buffer(out_ptr: u32, out_len: u32, data: &[u8]) {
    if out_ptr == 0 || out_len == 0 || data.is_empty() {
        return;
    }
    let copy_len = data.len().min(out_len as usize);
    let dst = output_slice::<u8>(out_ptr, copy_len);
    dst.copy_from_slice(&data[..copy_len]);
}

fn format_string_array(items: &[String]) -> String {
    let parts: Vec<String> = items.iter().map(|s| quote_control_json(s)).collect();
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
            let bytes = unsafe { input_slice::<u8>(options_json_ptr, options_json_len as usize) };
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
        let faces = unsafe { input_slice::<u32>(faces_ptr, faces_len as usize) };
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
