//! Compact binary-packet C-ABI dispatch for rich Rust modeling operators.

use crate::{kernel_status, KernelRuntime};
use forgeax_modeling_kernel::mesh::EditMesh;
use forgeax_modeling_kernel::ops::cage::exec_cage_packet;
use forgeax_modeling_kernel::ops::hole::exec_hole_packet;
use forgeax_modeling_kernel::ops::knife::exec_knife_packet;
use forgeax_modeling_kernel::ops::layer::exec_layer_packet;
use forgeax_modeling_kernel::ops::packet::{
    serialize_packet_result, BinReader, OpError, OpPacketResult, OpReportPacket,
};
use forgeax_modeling_kernel::ops::path_extrude::exec_path_extrude_packet;
use forgeax_modeling_kernel::ops::pipe_network::exec_pipe_network_packet;
use forgeax_modeling_kernel::ops::sheet::exec_sheet_packet;
use forgeax_modeling_kernel::ops::strands::exec_strands_packet;
use forgeax_modeling_kernel::ops::subd_limit::exec_snap_to_limit_packet;
use forgeax_modeling_kernel::ops::support_loops::exec_support_loops_packet;
use forgeax_modeling_kernel::ops::weld_edges::exec_weld_edges_packet;

pub const OP_PING: u32 = 0;
pub const OP_WELD_EDGES: u32 = 1;
pub const OP_SUPPORT_LOOPS: u32 = 2;
pub const OP_CAGE: u32 = 3;
pub const OP_LAYER: u32 = 4;
pub const OP_PATH_EXTRUDE: u32 = 5;
pub const OP_STRANDS: u32 = 6;
pub const OP_SNAP_TO_LIMIT: u32 = 7;
pub const OP_HOLE: u32 = 8;
pub const OP_KNIFE: u32 = 9;
pub const OP_SHEET: u32 = 10;
pub const OP_PIPE_NETWORK: u32 = 11;

fn dispatch_mesh_op(mesh: &mut EditMesh, op_id: u32, payload: &[u8]) -> OpPacketResult {
    let mut reader = BinReader::new(payload);
    match op_id {
        OP_PING => {
            let label = reader.opt_string()?;
            let mut report = OpReportPacket::new();
            report.add_role("ping", mesh.face_count() as u32);
            if let Some(msg) = label {
                report.extra_json = Some(forgeax_modeling_kernel::bake::full_cage::json_escape(&msg));
            }
            Ok(report)
        }
        OP_WELD_EDGES => exec_weld_edges_packet(mesh, &mut reader),
        OP_SUPPORT_LOOPS => exec_support_loops_packet(mesh, &mut reader),
        OP_CAGE => exec_cage_packet(mesh, &mut reader),
        OP_LAYER => exec_layer_packet(mesh, &mut reader),
        OP_PATH_EXTRUDE => exec_path_extrude_packet(mesh, &mut reader),
        OP_STRANDS => exec_strands_packet(mesh, &mut reader),
        OP_SNAP_TO_LIMIT => exec_snap_to_limit_packet(mesh, &mut reader),
        OP_HOLE => exec_hole_packet(mesh, &mut reader),
        OP_KNIFE => exec_knife_packet(mesh, &mut reader),
        OP_SHEET => exec_sheet_packet(mesh, &mut reader),
        OP_PIPE_NETWORK => exec_pipe_network_packet(mesh, &mut reader),
        _ => Err(OpError::internal(format!("unknown mesh op id {op_id}"))),
    }
}

/// Execute a binary-encoded modeling operator on `handle` and store its UTF-8 JSON
/// result packet in `rt.last_blob`.
///
/// Return code:
/// - `0`: operator succeeded (`last_blob` holds `{"ok":true,...}`)
/// - `1`: operator returned a structured `ModelingError` (`last_blob` holds `{"ok":false,"error":...}`)
/// - `-1`: invalid handle or kernel error (inspect `mk_last_error_*`)
#[no_mangle]
pub extern "C" fn mk_mesh_op_exec(
    handle: u64,
    op_id: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt: &mut KernelRuntime| {
        rt.clear_error();
        let payload = if payload_len == 0 {
            Vec::new()
        } else {
            unsafe {
                std::slice::from_raw_parts(payload_ptr as *const u8, payload_len as usize).to_vec()
            }
        };
        let mesh = rt.mesh_mut(handle)?;
        let tags_before = mesh.tag_names.len();
        let labels_before = mesh.label_names.len();
        let roles_before = mesh.role_names.len();
        let mats_before = mesh.material_names.len();
        let mut result = dispatch_mesh_op(mesh, op_id, &payload);
        if let Ok(ref mut report) = result {
            if mesh.tag_names.len() > tags_before {
                report.new_tags.extend_from_slice(&mesh.tag_names[tags_before..]);
            }
            if mesh.label_names.len() > labels_before {
                report
                    .new_labels
                    .extend_from_slice(&mesh.label_names[labels_before..]);
            }
            if mesh.role_names.len() > roles_before {
                report
                    .new_roles
                    .extend_from_slice(&mesh.role_names[roles_before..]);
            }
            if mesh.material_names.len() > mats_before {
                report
                    .new_materials
                    .extend_from_slice(&mesh.material_names[mats_before..]);
            }
        }
        let status = if result.is_ok() { 0 } else { 1 };
        rt.last_blob = serialize_packet_result(result);
        Ok(status)
    })
}
