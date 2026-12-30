//! FXSL selection, preview, part rename, and local-space selection transform C-ABI.

use super::{
    plain_err, solid_produce, solid_status, KernelRuntime, RichError, FLAG_CONSUME,
};
use crate::ffi::{input_slice, output_slice};
use forgeax_modeling_kernel::error::{json_escape, KernelError};
use forgeax_modeling_kernel::ops::assembly::{rename_part_tag, transform_selection_with_context};
use forgeax_modeling_kernel::selector::binding::preview_selector;
use forgeax_modeling_kernel::selector::{decode_fxsl, resolve_fxsl};

fn read_utf8_arg<'a>(field: &str, ptr: u32, len: u32) -> Result<&'a str, KernelError> {
    if ptr == 0 || len == 0 {
        return Err(KernelError::invalid_value(field, "string must be non-empty"));
    }
    let bytes = unsafe { input_slice::<u8>(ptr, len as usize) };
    std::str::from_utf8(bytes).map_err(|_| KernelError::invalid_value(field, "invalid UTF-8"))
}

fn read_fxsl_bytes<'a>(ptr: u32, len: u32) -> Result<&'a [u8], KernelError> {
    if ptr == 0 || len == 0 {
        return Err(KernelError::invalid_value("fxsl", "FXSL payload must be non-empty"));
    }
    Ok(unsafe { input_slice::<u8>(ptr, len as usize) })
}

fn format_preview_report(domain: &str, matched: usize, ids: &[i32]) -> Vec<u8> {
    let preview_cap = ids.len().min(64);
    let id_list = ids[..preview_cap]
        .iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let msg = format!("selector matched {matched} {domain} element(s)");
    format!(
        "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"domain\":{},\"count\":{},\"ids\":[{}],\"truncated\":{}}}}}]",
        json_escape(&msg),
        json_escape(domain),
        matched,
        id_list,
        ids.len() > preview_cap,
    )
    .into_bytes()
}

fn domain_name(domain: forgeax_modeling_kernel::selector::Domain) -> &'static str {
    match domain {
        forgeax_modeling_kernel::selector::Domain::Vert => "vertex",
        forgeax_modeling_kernel::selector::Domain::Edge => "edge",
        forgeax_modeling_kernel::selector::Domain::Face => "face",
    }
}

/// Evaluate an FXSL v1 selector on `h`, writing up to `out_cap` element IDs to `out_ptr`,
/// and return the total matched count.
#[no_mangle]
pub extern "C" fn mk_solid_select_fxsl(
    h: u64,
    fxsl_ptr: u32,
    fxsl_len: u32,
    out_ptr: u32,
    out_cap: u32,
) -> i32 {
    solid_status(|rt| {
        let bytes = read_fxsl_bytes(fxsl_ptr, fxsl_len)?;
        let ids = resolve_fxsl(rt.mesh(h)?, bytes)?;
        if out_ptr != 0 && out_cap > 0 {
            let n = ids.len().min(out_cap as usize);
            let out = unsafe { output_slice::<i32>(out_ptr, n) };
            out.copy_from_slice(&ids[..n]);
        }
        i32::try_from(ids.len())
            .map_err(|_| KernelError::invalid_value("selector", "selection count exceeds i32"))
    })
}

/// Evaluate an FXSL v1 selector without raising empty/cardinality errors, emitting the
/// selection summary in `last_op_report` and returning the matched count.
#[no_mangle]
pub extern "C" fn mk_solid_preview_fxsl(h: u64, fxsl_ptr: u32, fxsl_len: u32) -> i32 {
    solid_status(|rt| {
        let bytes = read_fxsl_bytes(fxsl_ptr, fxsl_len)?;
        let decoded = decode_fxsl(bytes)?;
        let report = preview_selector(rt.mesh(h)?, &decoded.root, decoded.cardinality, None)?;
        rt.set_op_report(format_preview_report(
            domain_name(report.domain),
            report.matched,
            &report.ids,
        ));
        i32::try_from(report.matched)
            .map_err(|_| KernelError::invalid_value("selector", "selection count exceeds i32"))
    })
}

/// Rename a `part:<name>` tag on a cloned `Solid` handle.
#[no_mangle]
pub extern "C" fn mk_solid_rename_part(
    h: u64,
    old_ptr: u32,
    old_len: u32,
    new_ptr: u32,
    new_len: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let old_name = read_utf8_arg("oldName", old_ptr, old_len).map_err(plain_err)?;
        let new_name = read_utf8_arg("newName", new_ptr, new_len).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        rename_part_tag(&mut work, old_name, new_name).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Apply a row-major 3x4 affine matrix (`12` `f64` values) around an optional pivot
/// (`3` `f64` values when `pivot_ptr != 0`) strictly to elements selected by `fxsl`.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_transform_fxsl(
    h: u64,
    fxsl_ptr: u32,
    fxsl_len: u32,
    mat12_ptr: u32,
    pivot_ptr: u32,
    require_isolated: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt: &mut KernelRuntime| {
        let bytes = read_fxsl_bytes(fxsl_ptr, fxsl_len).map_err(plain_err)?;
        if mat12_ptr == 0 {
            return Err(plain_err(KernelError::invalid_value(
                "matrix",
                "3x4 affine matrix pointer must be non-null",
            )));
        }
        let mut mat12 = [0.0f64; 12];
        mat12.copy_from_slice(unsafe { input_slice::<f64>(mat12_ptr, 12) });
        let pivot = if pivot_ptr != 0 {
            let p = unsafe { input_slice::<f64>(pivot_ptr, 3) };
            Some([p[0], p[1], p[2]])
        } else {
            None
        };
        let decoded = decode_fxsl(bytes).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let rep = transform_selection_with_context(
            &mut work,
            &decoded.root,
            decoded.cardinality,
            mat12,
            pivot,
            require_isolated != 0,
            None,
        )
        .map_err(|e| {
            let code = e.code as i32;
            (RichError::from(e), [0, -1, code, 0])
        })?;
        let msg = format!(
            "transformed {} vertex(es) across {} selected {} element(s)",
            rep.transformed_vertices,
            rep.selected_count,
            domain_name(rep.domain)
        );
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"domain\":{},\"selectedCount\":{},\"transformedVertices\":{},\"flippedWinding\":{}}}}}]",
                json_escape(&msg),
                json_escape(domain_name(rep.domain)),
                rep.selected_count,
                rep.transformed_vertices,
                rep.flipped_winding,
            )
            .into_bytes(),
        );
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}
