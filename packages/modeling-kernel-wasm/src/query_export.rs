//! Zero-copy C-ABI WASM exports for FXEM binary snapshot codec, full mesh quality
//! reporting, core mesh validation, visibility/seam-visibility audits, and full `toMesh`
//! export (`FMEX` v1 packet).
//!
//! Status convention:
//! - `0`: succeeded (`rt.last_blob` holds UTF-8 JSON or binary packet bytes)
//! - `1`: domain/validation error (`rt.last_blob` holds UTF-8 JSON or error message)
//! - `< 0`: kernel/FFI error (invalid handle, invalid UTF-8)

use crate::ffi::{input_slice, quote_control_json};
use forgeax_modeling_kernel::arena::Handle;
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::query::export_mesh::{
    edge_kinds_from_json, encode_export_error_json, encode_export_packet, export_mesh_from_json,
    export_mesh_with_surface_from_json,
};
use forgeax_modeling_kernel::query::quality_report::mesh_quality_report_json;
use forgeax_modeling_kernel::query::validate_core::{
    face_thickness_exact, uv_overlap_pairs_exact, validate_mesh_core_json,
};
use forgeax_modeling_kernel::query::visibility::{audit_visibility_json, seam_visibility_json};
use forgeax_modeling_kernel::uv::fxem::{
    decode_fxem_with_names, encode_fxem_with_names_json, FxemNames,
};

use super::{corner_channel, kernel_status};

fn format_string_array(items: &[String]) -> String {
    let mut out = String::from("[");
    for (idx, s) in items.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(&quote_control_json(s));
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
            let bytes = unsafe { input_slice::<u8>(names_json_ptr, names_json_len as usize) };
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
        let bytes = unsafe { input_slice::<u8>(bytes_ptr, bytes_len as usize) };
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
                    Some(h) => quote_control_json(h),
                    None => "null".to_string(),
                };
                rt.last_blob = format!(
                    "{{\"code\":{},\"message\":{},\"detail\":{},\"hint\":{}}}",
                    quote_control_json(be.code),
                    quote_control_json(&be.message),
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
            let bytes = unsafe { input_slice::<u8>(limits_json_ptr, limits_json_len as usize) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("limitsJson", "invalid UTF-8"))?
        };
        let face_ids = if use_all_faces != 0 {
            None
        } else {
            Some(unsafe { input_slice::<u32>(faces_ptr, faces_len as usize) })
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
            let bytes = unsafe { input_slice::<u8>(options_json_ptr, options_json_len as usize) };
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
            let bytes = unsafe { input_slice::<u8>(options_json_ptr, options_json_len as usize) };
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
            let bytes = unsafe { input_slice::<u8>(options_json_ptr, options_json_len as usize) };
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
            let bytes = unsafe { input_slice::<u8>(options_json_ptr, options_json_len as usize) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
        };
        let transfer = if transfer_len == 0 {
            None
        } else {
            Some(unsafe { input_slice::<u8>(transfer_ptr, transfer_len as usize) })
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
            let bytes = unsafe { input_slice::<u8>(options_json_ptr, options_json_len as usize) };
            std::str::from_utf8(bytes)
                .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
        };
        let transfer = if transfer_len == 0 {
            None
        } else {
            Some(unsafe { input_slice::<u8>(transfer_ptr, transfer_len as usize) })
        };
        let surfaces_str = if surfaces_json_len == 0 {
            None
        } else {
            let bytes = unsafe { input_slice::<u8>(surfaces_json_ptr, surfaces_json_len as usize) };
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
            let bytes = unsafe { input_slice::<u8>(normals_json_ptr, normals_json_len as usize) };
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

/// Compute exact face wall thickness pairs `(face, distance)` within `(minimum, max_width]`
/// on a live Rust `EditMesh` handle.
///
/// Output (`rt.last_blob`): `[count: u32, pad: u32]` + `count * [face: i32, pad: u32, distance: f64]`.
#[no_mangle]
pub extern "C" fn mk_mesh_face_thickness(handle: u64, max_width: f64, minimum: f64) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let entries = {
            let Some(mesh) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            face_thickness_exact(mesh, max_width, minimum)
        };
        let mut blob = Vec::with_capacity(8 + entries.len() * 16);
        blob.extend_from_slice(&(entries.len() as u32).to_le_bytes());
        blob.extend_from_slice(&0u32.to_le_bytes());
        for (face, dist) in entries {
            blob.extend_from_slice(&face.to_le_bytes());
            blob.extend_from_slice(&0u32.to_le_bytes());
            blob.extend_from_slice(&dist.to_le_bytes());
        }
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Compute exact 2D UV triangle interior overlap face pairs `(lo, hi)` on a live Rust `EditMesh`.
///
/// Output (`rt.last_blob`): `[count: u32]` + `count * [lo: i32, hi: i32]`.
#[no_mangle]
pub extern "C" fn mk_mesh_uv_overlap_pairs(
    handle: u64,
    faces_ptr: u32,
    faces_len: u32,
    use_all: u32,
    channel_id: u8,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let channel = corner_channel(channel_id)?;
        let owned_faces = if use_all != 0 {
            None
        } else {
            let count = faces_len as usize;
            if count > 0 && faces_ptr == 0 {
                return Err(KernelError::invalid_value(
                    "faces",
                    "null pointer with non-zero face count",
                ));
            }
            let byte_len = count
                .checked_mul(4)
                .ok_or_else(|| KernelError::invalid_value("faces", "byte length overflow"))?;
            let raw = unsafe { input_slice::<u8>(faces_ptr, byte_len as u32 as usize) };
            let mut vec = Vec::with_capacity(count);
            for ch in raw.chunks_exact(4) {
                vec.push(i32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]));
            }
            Some(vec)
        };
        let pairs = {
            let Some(mesh) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            uv_overlap_pairs_exact(mesh, owned_faces.as_deref(), channel)
        };
        let mut blob = Vec::with_capacity(4 + pairs.len() * 8);
        blob.extend_from_slice(&(pairs.len() as u32).to_le_bytes());
        for (lo, hi) in pairs {
            blob.extend_from_slice(&lo.to_le_bytes());
            blob.extend_from_slice(&hi.to_le_bytes());
        }
        rt.last_blob = blob;
        Ok(0)
    })
}
