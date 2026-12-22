//! Protocol RPC adapters for FXEM binary snapshot codec, full mesh quality reporting,
//! core mesh validation, visibility/seam-visibility audits, and full `toMesh` export (`FMEX` v1).

use crate::rpc::pack_rpc_reply;
use crate::wire::BinReader;
use crate::ProtocolRuntime;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::mesh::CornerChannelKind;
#[cfg(feature = "rpc-mesh")]
use forgeax_modeling_kernel::query::export_mesh::export_mesh_from_json;
use forgeax_modeling_kernel::query::export_mesh::{
    edge_kinds_from_json, encode_export_error_json, encode_export_packet,
    export_mesh_with_surface_from_json,
};
use forgeax_modeling_kernel::query::quality_report::mesh_quality_report_json;
#[cfg(feature = "rpc-mesh")]
use forgeax_modeling_kernel::query::validate_core::face_thickness_exact;
use forgeax_modeling_kernel::query::validate_core::{
    uv_overlap_pairs_exact, validate_mesh_core_json,
};
#[cfg(feature = "rpc-mesh")]
use forgeax_modeling_kernel::query::visibility::{audit_visibility_json, seam_visibility_json};
use forgeax_modeling_kernel::uv::fxem::{
    decode_fxem_with_names, encode_fxem_with_names_json, FxemNames,
};

fn corner_channel(id: u8) -> Result<CornerChannelKind, KernelError> {
    CornerChannelKind::from_id(id)
        .ok_or_else(|| KernelError::invalid_value("channel", "invalid corner channel id"))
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
    let patch_tail = if names.patch_count > 0 {
        format!(",\"patchCount\":{}", names.patch_count)
    } else {
        String::new()
    };
    format!(
        "{{\"tags\":{},\"labels\":{},\"roles\":{},\"materials\":{},\"tagWords\":{}{}}}",
        format_string_array(&names.tags),
        format_string_array(&names.labels),
        format_string_array(&names.roles),
        format_string_array(&names.materials),
        names.tag_words,
        patch_tail,
    )
    .into_bytes()
}

#[inline(never)]
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    submethod: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match submethod {
        "encode_fxem" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let rest = r.read_bytes(r.remaining())?;
            let names_str = if rest.is_empty() {
                ""
            } else {
                std::str::from_utf8(rest)
                    .map_err(|_| KernelError::invalid_value("namesJson", "invalid UTF-8"))?
            };
            let mesh = rt.mesh(handle)?;
            encode_fxem_with_names_json(mesh, names_str)
                .map_err(|e| KernelError::invalid_value("namesJson", e.message))
        }
        "decode_fxem" => {
            let mut r = BinReader::new(payload);
            let target_handle = r.read_u64()?;
            let bytes = r.read_bytes(r.remaining())?;
            match decode_fxem_with_names(bytes) {
                Ok((decoded, names)) => {
                    *rt.mesh_mut(target_handle)? = decoded;
                    Ok(pack_rpc_reply(0, serialize_fxem_names(&names)))
                }
                Err(be) => {
                    let hint = match &be.hint {
                        Some(h) => json_escape(h),
                        None => "null".to_string(),
                    };
                    let err_blob = format!(
                        "{{\"code\":{},\"message\":{},\"detail\":{},\"hint\":{}}}",
                        json_escape(be.code),
                        json_escape(&be.message),
                        be.detail_json,
                        hint,
                    )
                    .into_bytes();
                    Ok(pack_rpc_reply(1, err_blob))
                }
            }
        }
        "quality_report" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let use_all_faces = r.read_u8()? != 0;
            let face_count = r.read_u32()? as usize;
            let faces_vec = if use_all_faces {
                None
            } else {
                Some(r.read_u32_vec(face_count)?)
            };
            let limits_bytes = r.read_bytes(r.remaining())?;
            let limits_str = if limits_bytes.is_empty() {
                ""
            } else {
                std::str::from_utf8(limits_bytes)
                    .map_err(|_| KernelError::invalid_value("limitsJson", "invalid UTF-8"))?
            };
            let mesh = rt.mesh(handle)?;
            match mesh_quality_report_json(mesh, faces_vec.as_deref(), limits_str) {
                Ok(json) => Ok(pack_rpc_reply(0, json.into_bytes())),
                Err(msg) => Ok(pack_rpc_reply(1, msg.into_bytes())),
            }
        }
        "validate_core" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let rest = r.read_bytes(r.remaining())?;
            let opts_str = if rest.is_empty() {
                ""
            } else {
                std::str::from_utf8(rest)
                    .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
            };
            let mesh = rt.mesh(handle)?;
            match validate_mesh_core_json(mesh, opts_str) {
                Ok(json) => Ok(pack_rpc_reply(0, json.into_bytes())),
                Err(msg) => Ok(pack_rpc_reply(1, msg.into_bytes())),
            }
        }
        #[cfg(feature = "rpc-mesh")]
        "audit_visibility" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let rest = r.read_bytes(r.remaining())?;
            let opts_str = if rest.is_empty() {
                ""
            } else {
                std::str::from_utf8(rest)
                    .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
            };
            let mesh = rt.mesh(handle)?;
            match audit_visibility_json(mesh, opts_str) {
                Ok(json) => Ok(pack_rpc_reply(0, json.into_bytes())),
                Err(err_json) => Ok(pack_rpc_reply(1, err_json.into_bytes())),
            }
        }
        #[cfg(feature = "rpc-mesh")]
        "seam_visibility" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let rest = r.read_bytes(r.remaining())?;
            let opts_str = if rest.is_empty() {
                ""
            } else {
                std::str::from_utf8(rest)
                    .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
            };
            let mesh = rt.mesh(handle)?;
            match seam_visibility_json(mesh, opts_str) {
                Ok(json) => Ok(pack_rpc_reply(0, json.into_bytes())),
                Err(err_json) => Ok(pack_rpc_reply(1, err_json.into_bytes())),
            }
        }
        #[cfg(feature = "rpc-mesh")]
        "export" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let opt_bytes = r.read_blob()?;
            let opts_str = if opt_bytes.is_empty() {
                ""
            } else {
                std::str::from_utf8(opt_bytes)
                    .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
            };
            let has_transfer = r.read_u8()? != 0;
            let transfer = if has_transfer {
                let b = r.read_bytes(r.remaining())?;
                if b.is_empty() {
                    None
                } else {
                    Some(b)
                }
            } else {
                None
            };
            let mesh = rt.mesh(handle)?;
            match export_mesh_from_json(mesh, opts_str, transfer) {
                Ok(output) => Ok(pack_rpc_reply(0, encode_export_packet(&output))),
                Err(err) => Ok(pack_rpc_reply(
                    1,
                    encode_export_error_json(&err).into_bytes(),
                )),
            }
        }
        "export_with_surface" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let transfer_mesh_handle = r.read_u64()?;
            let opt_bytes = r.read_blob()?;
            let opts_str = if opt_bytes.is_empty() {
                ""
            } else {
                std::str::from_utf8(opt_bytes)
                    .map_err(|_| KernelError::invalid_value("optionsJson", "invalid UTF-8"))?
            };
            let has_transfer = r.read_u8()? != 0;
            let transfer = if has_transfer {
                let b = r.read_blob()?;
                if b.is_empty() {
                    None
                } else {
                    Some(b)
                }
            } else {
                None
            };
            let has_surfaces = r.read_u8()? != 0;
            let surfaces_str =
                if has_surfaces {
                    let b = r.read_blob()?;
                    if b.is_empty() {
                        None
                    } else {
                        Some(std::str::from_utf8(b).map_err(|_| {
                            KernelError::invalid_value("surfacesJson", "invalid UTF-8")
                        })?)
                    }
                } else {
                    None
                };
            let mesh = rt.mesh(handle)?;
            let transfer_mesh = if transfer_mesh_handle == 0 {
                None
            } else if transfer_mesh_handle == handle {
                Some(mesh)
            } else {
                Some(rt.mesh(transfer_mesh_handle)?)
            };
            match export_mesh_with_surface_from_json(
                mesh,
                opts_str,
                transfer,
                transfer_mesh,
                surfaces_str,
            ) {
                Ok(output) => Ok(pack_rpc_reply(0, encode_export_packet(&output))),
                Err(err) => Ok(pack_rpc_reply(
                    1,
                    encode_export_error_json(&err).into_bytes(),
                )),
            }
        }
        "edge_kinds" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let rest = r.read_bytes(r.remaining())?;
            let normals_str = if rest.is_empty() {
                ""
            } else {
                std::str::from_utf8(rest)
                    .map_err(|_| KernelError::invalid_value("normalsJson", "invalid UTF-8"))?
            };
            let mesh = rt.mesh(handle)?;
            match edge_kinds_from_json(mesh, normals_str) {
                Ok(kinds) => Ok(pack_rpc_reply(0, kinds)),
                Err(err) => Ok(pack_rpc_reply(
                    1,
                    encode_export_error_json(&err).into_bytes(),
                )),
            }
        }
        #[cfg(feature = "rpc-mesh")]
        "face_thickness" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let max_width = r.read_f64()?;
            let minimum = r.read_f64()?;
            let mesh = rt.mesh(handle)?;
            let entries = face_thickness_exact(mesh, max_width, minimum);
            let mut blob = Vec::with_capacity(8 + entries.len() * 16);
            blob.extend_from_slice(&(entries.len() as u32).to_le_bytes());
            blob.extend_from_slice(&0u32.to_le_bytes());
            for (face, dist) in entries {
                blob.extend_from_slice(&face.to_le_bytes());
                blob.extend_from_slice(&0u32.to_le_bytes());
                blob.extend_from_slice(&dist.to_le_bytes());
            }
            Ok(blob)
        }
        "uv_overlap_pairs" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let use_all = r.read_u8()? != 0;
            let channel_id = r.read_u8()?;
            let channel = corner_channel(channel_id)?;
            let face_count = r.read_u32()? as usize;
            let owned_faces = if use_all {
                None
            } else {
                Some(r.read_i32_vec(face_count)?)
            };
            let mesh = rt.mesh(handle)?;
            let pairs = uv_overlap_pairs_exact(mesh, owned_faces.as_deref(), channel);
            let mut blob = Vec::with_capacity(4 + pairs.len() * 8);
            blob.extend_from_slice(&(pairs.len() as u32).to_le_bytes());
            for (lo, hi) in pairs {
                blob.extend_from_slice(&lo.to_le_bytes());
                blob.extend_from_slice(&hi.to_le_bytes());
            }
            Ok(blob)
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown query_export RPC method 'rpc.query.{submethod}'"),
        )),
    }
}
