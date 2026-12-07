//! Protocol RPC adapters for full-contract live-handle booleans (`boolean_op`)
//! and face extraction (`extract_faces`).

use crate::rpc::pack_rpc_reply;
use crate::wire::{BinReader, BinWriter};
use crate::ProtocolRuntime;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::ops::boolean_full::{boolean_op_full_json, extract_faces_mesh};
use forgeax_modeling_kernel::uv::fxem::FxemNames;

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

#[inline(never)]
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    submethod: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match submethod {
        "boolean_op" => {
            let mut r = BinReader::new(payload);
            let target_handle = r.read_u64()?;
            let operand_handle = r.read_u64()?;
            let options_bytes = r.read_bytes(r.remaining())?;
            let options_str = if options_bytes.is_empty() {
                "{}"
            } else {
                std::str::from_utf8(options_bytes)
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
                    Ok(pack_rpc_reply(0, json.into_bytes()))
                }
                Err(err) => Ok(pack_rpc_reply(1, err.to_json().into_bytes())),
            }
        }
        "extract_faces" => {
            let mut r = BinReader::new(payload);
            let source_handle = r.read_u64()?;
            let face_count = r.read_u32()? as usize;
            let faces = r.read_u32_vec(face_count)?;
            let source = rt.mesh(source_handle)?;
            let extracted = extract_faces_mesh(source, &faces);
            let names_json = serialize_fxem_names(&FxemNames::from_mesh(&extracted));
            let handle = rt.meshes.insert(extracted).0;
            let mut w = BinWriter::with_capacity(8 + names_json.len());
            w.push_u64(handle);
            w.push_bytes(&names_json);
            Ok(w.finish())
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown boolean_full RPC method 'rpc.bool_full.{submethod}'"),
        )),
    }
}
