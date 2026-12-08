//! Zero-copy C-ABI WASM exports for FXEM binary snapshot codec, full mesh quality
//! reporting, core mesh validation, visibility/seam-visibility audits, and full `toMesh`
//! export (`FMEX` v1 packet).
//!
//! Status convention:
//! - `0`: succeeded (`rt.last_blob` holds UTF-8 JSON or binary packet bytes)
//! - `1`: domain/validation error (`rt.last_blob` holds UTF-8 JSON or error message)
//! - `< 0`: kernel/FFI error (invalid handle, invalid UTF-8)

use forgeax_modeling_kernel::arena::Handle;
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::query::export_mesh::{
    edge_kinds_from_json, encode_export_error_json, encode_export_packet, export_mesh_from_json,
    export_mesh_with_surface_from_json,
};
use forgeax_modeling_kernel::query::quality_report::mesh_quality_report_json;
use forgeax_modeling_kernel::query::validate_core::validate_mesh_core_json;
use forgeax_modeling_kernel::query::visibility::{audit_visibility_json, seam_visibility_json};
use forgeax_modeling_kernel::uv::fxem::{
    decode_fxem_with_names, encode_fxem_with_names_json, FxemNames,
};

use super::kernel_status;

#[inline]
unsafe fn read_bytes<'a>(ptr: u32, len: u32) -> &'a [u8] {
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
    let mut out = String::from("[");
    for (idx, s) in items.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(&json_escape(s));
    }
    out.push(']');
    out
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

/// Encode a live Rust EditMesh handle into FXEM v1 binary bytes stored in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_encode_fxem(
    handle: u64,
    names_json_ptr: u32,
    names_json_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let names_str = if names_json_len == 0 {
            ""
        } else {
            let bytes = unsafe { read_bytes(names_json_ptr, names_json_len) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("namesJson", "invalid UTF-8"))?
        };
        let encoded = {
            let Some(mesh) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            encode_fxem_with_names_json(mesh, names_str)
                .map_err(|e| KernelError::invalid_value("namesJson", e.message))?
        };
        rt.last_blob = encoded;
        Ok(0)
    })
}

/// Decode FXEM v1 binary bytes into an existing Rust EditMesh handle, storing parsed
/// `FxemNames` JSON (or structured error JSON on status `1`) in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_decode_fxem(target_handle: u64, bytes_ptr: u32, bytes_len: u32) -> i32 {
    kernel_status(|rt| {
        let bytes = unsafe { read_bytes(bytes_ptr, bytes_len) };
        match decode_fxem_with_names(bytes) {
            Ok((decoded, names)) => {
                let Some(slot) = rt.meshes.get_mut(Handle(target_handle)) else {
                    return Err(KernelError::invalid_handle());
                };
                *slot = decoded;
                rt.last_blob = serialize_fxem_names(&names);
                Ok(0)
            }
            Err(be) => {
                let hint = match &be.hint {
                    Some(h) => json_escape(h),
                    None => "null".to_string(),
                };
                rt.last_blob = format!(
                    "{{\"code\":{},\"message\":{},\"detail\":{},\"hint\":{}}}",
                    json_escape(be.code),
                    json_escape(&be.message),
                    be.detail_json,
                    hint,
                )
                .into_bytes();
                Ok(1)
            }
        }
    })
}

/// Run full `meshQuality` report on a Rust EditMesh handle.
/// Returns `0` with report JSON in `rt.last_blob`, or `1` with error message in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_quality_report(
    handle: u64,
    faces_ptr: u32,
    faces_len: u32,
    use_all_faces: u32,
    limits_json_ptr: u32,
    limits_json_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let limits_str = if limits_json_len == 0 {
            ""
        } else {
            let bytes = unsafe { read_bytes(limits_json_ptr, limits_json_len) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("limitsJson", "invalid UTF-8"))?
        };
        let face_ids = if use_all_faces != 0 {
            None
        } else {
            Some(unsafe { read_u32_slice(faces_ptr, faces_len) })
        };
        let result = {
            let Some(mesh) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            mesh_quality_report_json(mesh, face_ids, limits_str)
        };
        match result {
            Ok(json) => {
                rt.last_blob = json.into_bytes();
                Ok(0)
            }
            Err(msg) => {
                rt.last_blob = msg.into_bytes();
                Ok(1)
            }
        }
    })
}

/// Run core `validateMesh` checks on a Rust EditMesh handle.
/// Returns `0` with report JSON in `rt.last_blob`, or `1` with error message in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_validate_core(
    handle: u64,
    options_json_ptr: u32,
    options_json_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let opts_str = if options_json_len == 0 {
            ""
        } else {
            let bytes = unsafe { read_bytes(options_json_ptr, options_json_len) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
        };
        let result = {
            let Some(mesh) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            validate_mesh_core_json(mesh, opts_str)
        };
        match result {
            Ok(json) => {
                rt.last_blob = json.into_bytes();
                Ok(0)
            }
            Err(msg) => {
                rt.last_blob = msg.into_bytes();
                Ok(1)
            }
        }
    })
}

/// Run `auditVisibility` on a Rust EditMesh handle.
/// Returns `0` with report JSON in `rt.last_blob`, or `1` with structured error JSON in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_audit_visibility(
    handle: u64,
    options_json_ptr: u32,
    options_json_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let opts_str = if options_json_len == 0 {
            ""
        } else {
            let bytes = unsafe { read_bytes(options_json_ptr, options_json_len) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
        };
        let result = {
            let Some(mesh) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            audit_visibility_json(mesh, opts_str)
        };
        match result {
            Ok(json) => {
                rt.last_blob = json.into_bytes();
                Ok(0)
            }
            Err(err_json) => {
                rt.last_blob = err_json.into_bytes();
                Ok(1)
            }
        }
    })
}

/// Run `seamVisibility` on a Rust EditMesh handle.
/// Returns `0` with report JSON in `rt.last_blob`, or `1` with structured error JSON in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_seam_visibility(
    handle: u64,
    options_json_ptr: u32,
    options_json_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let opts_str = if options_json_len == 0 {
            ""
        } else {
            let bytes = unsafe { read_bytes(options_json_ptr, options_json_len) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
        };
        let result = {
            let Some(mesh) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            seam_visibility_json(mesh, opts_str)
        };
        match result {
            Ok(json) => {
                rt.last_blob = json.into_bytes();
                Ok(0)
            }
            Err(err_json) => {
                rt.last_blob = err_json.into_bytes();
                Ok(1)
            }
        }
    })
}

/// Run full `exportMesh` (`toMesh` / `finish`) on a Rust EditMesh handle.
/// Returns `0` with `FMEX` v1 binary packet in `rt.last_blob`, or `1` with structured error JSON in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_export(
    handle: u64,
    options_json_ptr: u32,
    options_json_len: u32,
    transfer_ptr: u32,
    transfer_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let opts_str = if options_json_len == 0 {
            ""
        } else {
            let bytes = unsafe { read_bytes(options_json_ptr, options_json_len) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
        };
        let transfer = if transfer_len == 0 {
            None
        } else {
            Some(unsafe { read_bytes(transfer_ptr, transfer_len) })
        };
        let result = {
            let Some(mesh) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            export_mesh_from_json(mesh, opts_str, transfer)
        };
        match result {
            Ok(output) => {
                rt.last_blob = encode_export_packet(&output);
                Ok(0)
            }
            Err(err) => {
                rt.last_blob = encode_export_error_json(&err).into_bytes();
                Ok(1)
            }
        }
    })
}

/// Run full `exportMesh` (`toMesh` / `finish`) with optional live transfer source `EditMesh`
/// handle (`0` = none) and optional separate recorded NURBS patches JSON (`surfaces_json`).
/// Returns `0` with `FMEX` v1 binary packet in `rt.last_blob`, or `1` with structured error JSON in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_export_with_surface(
    handle: u64,
    options_json_ptr: u32,
    options_json_len: u32,
    transfer_ptr: u32,
    transfer_len: u32,
    transfer_mesh_handle: u64,
    surfaces_json_ptr: u32,
    surfaces_json_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let opts_str = if options_json_len == 0 {
            ""
        } else {
            let bytes = unsafe { read_bytes(options_json_ptr, options_json_len) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
        };
        let transfer = if transfer_len == 0 {
            None
        } else {
            Some(unsafe { read_bytes(transfer_ptr, transfer_len) })
        };
        let surfaces_str = if surfaces_json_len == 0 {
            None
        } else {
            let bytes = unsafe { read_bytes(surfaces_json_ptr, surfaces_json_len) };
            Some(
                std::str::from_utf8(bytes)
                    .map_err(|_| KernelError::invalid_value("surfacesJson", "invalid UTF-8"))?,
            )
        };
        let result = {
            let Some(mesh) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            let transfer_mesh = if transfer_mesh_handle == 0 {
                None
            } else if transfer_mesh_handle == handle {
                Some(mesh)
            } else {
                let Some(src) = rt.meshes.get(Handle(transfer_mesh_handle)) else {
                    return Err(KernelError::invalid_handle());
                };
                Some(src)
            };
            export_mesh_with_surface_from_json(mesh, opts_str, transfer, transfer_mesh, surfaces_str)
        };
        match result {
            Ok(output) => {
                rt.last_blob = encode_export_packet(&output);
                Ok(0)
            }
            Err(err) => {
                rt.last_blob = encode_export_error_json(&err).into_bytes();
                Ok(1)
            }
        }
    })
}

/// Compute derived per-edge `EDGE_KIND` bitmask table (`edgeKinds` from `finish.ts`) on a
/// Rust `EditMesh` handle under a JSON-encoded `NormalMode`.
/// Returns `0` with raw edge-kind bytes in `rt.last_blob`, or `1` with structured error JSON in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_edge_kinds(
    handle: u64,
    normals_json_ptr: u32,
    normals_json_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let normals_str = if normals_json_len == 0 {
            ""
        } else {
            let bytes = unsafe { read_bytes(normals_json_ptr, normals_json_len) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("normalsJson", "invalid UTF-8"))?
        };
        let result = {
            let Some(mesh) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            edge_kinds_from_json(mesh, normals_str)
        };
        match result {
            Ok(kinds) => {
                rt.last_blob = kinds;
                Ok(0)
            }
            Err(err) => {
                rt.last_blob = encode_export_error_json(&err).into_bytes();
                Ok(1)
            }
        }
    })
}
