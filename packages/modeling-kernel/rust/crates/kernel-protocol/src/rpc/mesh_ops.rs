//! Compact binary-packet protocol RPC dispatch for rich Rust modeling operators.

use crate::rpc::pack_rpc_reply;
use crate::wire::BinReader as WireReader;
use crate::ProtocolRuntime;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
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
                report.extra_json = Some(forgeax_modeling_kernel::error::json_escape(&msg));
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

#[inline(never)]
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    submethod: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match submethod {
        "exec" => {
            let mut r = WireReader::new(payload);
            let handle = r.read_u64()?;
            let op_id = r.read_u32()?;
            let op_payload = r.read_bytes(r.remaining())?;
            let mesh = rt.mesh_mut(handle)?;
            let tags_before = mesh.tag_names.len();
            let labels_before = mesh.label_names.len();
            let roles_before = mesh.role_names.len();
            let mats_before = mesh.material_names.len();
            let mut result = dispatch_mesh_op(mesh, op_id, op_payload);
            if let Ok(ref mut report) = result {
                if mesh.tag_names.len() > tags_before {
                    report
                        .new_tags
                        .extend_from_slice(&mesh.tag_names[tags_before..]);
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
            Ok(pack_rpc_reply(status, serialize_packet_result(result)))
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown mesh_ops RPC method 'rpc.mesh_ops.{submethod}'"),
        )),
    }
}
