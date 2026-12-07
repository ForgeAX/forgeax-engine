//! `FXM1` command batch stream executor and deterministic parallel batch runner.

use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::mesh::geom::{is_closed, volume_about};
use forgeax_modeling_kernel::mesh::{CornerChannelKind, EditMesh};
use forgeax_modeling_kernel::ops::bevel::{bevel_edges, BevelParams};
use forgeax_modeling_kernel::ops::boolean::{boolean_mesh, BooleanOp};
use forgeax_modeling_kernel::ops::primitives::{
    append_box, append_cylinder, append_plane, append_sphere, append_torus, mark_edge_flags,
    rotate_faces, scale_faces, set_material_faces, tag_faces, translate_faces, Attribution,
};
use forgeax_modeling_kernel::ops::region::{extrude, inset, RegionMode};
use forgeax_modeling_kernel::ops::remesh::{
    isotropic_remesh, qem_simplify, RemeshOptions, SimplifyOptions,
};
use forgeax_modeling_kernel::ops::subdivide::{subdivide, SubdivisionBoundary, SubdivisionScheme};
use forgeax_modeling_kernel::ops::wave2::{delete_faces, flip_faces, mirror, offset, weld};
use forgeax_modeling_kernel::query::export_mesh::{encode_export_packet, export_mesh_from_json};
use forgeax_modeling_kernel::selector::resolve_fxsl;
use forgeax_modeling_kernel::uv::fxem::{decode_fxem, encode_fxem, FxemNames};
use forgeax_modeling_kernel::uv::{
    auto_uv, pack_uv_skyline, project_uv, unwrap_uv_lscm, ProjectionMode, SeamSource,
};

use crate::wire::*;
use crate::ProtocolRuntime;

pub struct SessionState {
    pub mesh: EditMesh,
    pub sel_faces: Vec<i32>,
    pub sel_edges: Vec<i32>,
}

impl SessionState {
    pub fn new() -> Self {
        Self {
            mesh: EditMesh::new(),
            sel_faces: Vec::new(),
            sel_edges: Vec::new(),
        }
    }

    fn effective_faces(&self) -> Vec<i32> {
        if self.sel_faces.is_empty() {
            self.mesh.faces()
        } else {
            self.sel_faces
                .iter()
                .copied()
                .filter(|&f| self.mesh.is_face_alive(f))
                .collect()
        }
    }

    fn effective_edges(&self) -> Vec<i32> {
        if self.sel_edges.is_empty() {
            self.mesh.edges()
        } else {
            self.sel_edges
                .iter()
                .copied()
                .filter(|&e| self.mesh.is_edge_alive(e))
                .collect()
        }
    }
}

impl Default for SessionState {
    fn default() -> Self {
        Self::new()
    }
}

fn attribution_from_names(mesh: &mut EditMesh, tag: &str, mat: &str) -> Attribution {
    let tag_id = if tag.is_empty() {
        0
    } else {
        mesh.tag_index(tag, true)
    };
    let mat_id = if mat.is_empty() {
        0
    } else {
        mesh.name_index_material(mat)
    };
    Attribution {
        label: 0,
        material: mat_id,
        tag: tag_id,
    }
}

fn label_id_from_name(mesh: &mut EditMesh, label: &str) -> i32 {
    if label.is_empty() {
        0
    } else {
        mesh.name_index_label(label)
    }
}

fn corner_channel(id: u8) -> Result<CornerChannelKind, KernelError> {
    CornerChannelKind::from_id(id)
        .ok_or_else(|| KernelError::invalid_value("channel", "invalid corner channel id"))
}

fn region_mode(id: u8) -> Result<RegionMode, KernelError> {
    RegionMode::from_u8(id)
        .ok_or_else(|| KernelError::invalid_value("region", "invalid region mode"))
}

fn apply_op(
    session: &mut SessionState,
    opcode: u16,
    payload: &[u8],
    blobs: &mut Vec<(u32, Vec<u8>)>,
) -> Result<(), KernelError> {
    let mut r = BinReader::new(payload);
    match opcode {
        OP_LOAD_FXEM => {
            let mesh = decode_fxem(payload).map_err(|e| {
                KernelError::new(KernelErrorCode::InvalidArgument, "fxem", e.message)
            })?;
            session.mesh = mesh;
            session.sel_faces.clear();
            session.sel_edges.clear();
        }
        OP_BOX => {
            let size = r.read_vec3()?;
            let segs = [r.read_u32()?, r.read_u32()?, r.read_u32()?];
            let center = r.read_vec3()?;
            let tag = r.read_str()?;
            let mat = r.read_str()?;
            let attr = attribution_from_names(&mut session.mesh, tag, mat);
            session.sel_faces = append_box(&mut session.mesh, size, segs, center, attr)?;
        }
        OP_PLANE => {
            let w = r.read_f64()?;
            let h = r.read_f64()?;
            let nx = r.read_u32()?;
            let ny = r.read_u32()?;
            let center = r.read_vec3()?;
            let tag = r.read_str()?;
            let mat = r.read_str()?;
            let attr = attribution_from_names(&mut session.mesh, tag, mat);
            session.sel_faces = append_plane(&mut session.mesh, w, h, nx, ny, center, attr)?;
        }
        OP_SPHERE => {
            let radius = r.read_f64()?;
            let w_seg = r.read_u32()?;
            let h_seg = r.read_u32()?;
            let center = r.read_vec3()?;
            let tag = r.read_str()?;
            let mat = r.read_str()?;
            let attr = attribution_from_names(&mut session.mesh, tag, mat);
            session.sel_faces =
                append_sphere(&mut session.mesh, radius, w_seg, h_seg, center, attr)?;
        }
        OP_CYLINDER => {
            let r_top = r.read_f64()?;
            let r_bot = r.read_f64()?;
            let height = r.read_f64()?;
            let rad_seg = r.read_u32()?;
            let h_seg = r.read_u32()?;
            let open_ended = r.read_u8()? != 0;
            let center = r.read_vec3()?;
            let tag = r.read_str()?;
            let mat = r.read_str()?;
            let attr = attribution_from_names(&mut session.mesh, tag, mat);
            session.sel_faces = append_cylinder(
                &mut session.mesh,
                r_top,
                r_bot,
                height,
                rad_seg,
                h_seg,
                open_ended,
                center,
                attr,
            )?;
        }
        OP_TORUS => {
            let radius = r.read_f64()?;
            let tube = r.read_f64()?;
            let rad_seg = r.read_u32()?;
            let tub_seg = r.read_u32()?;
            let angle_deg = r.read_f64()?;
            let center = r.read_vec3()?;
            let tag = r.read_str()?;
            let mat = r.read_str()?;
            let attr = attribution_from_names(&mut session.mesh, tag, mat);
            session.sel_faces = append_torus(
                &mut session.mesh,
                radius,
                tube,
                rad_seg,
                tub_seg,
                angle_deg,
                center,
                attr,
            )?;
        }
        OP_SELECT_ALL_FACES => {
            session.sel_faces = session.mesh.faces();
        }
        OP_SELECT_FXSL_FACES => {
            session.sel_faces = resolve_fxsl(&session.mesh, payload)?;
        }
        OP_SELECT_FXSL_EDGES => {
            session.sel_edges = resolve_fxsl(&session.mesh, payload)?;
        }
        OP_SELECT_ALL_EDGES => {
            session.sel_edges = session.mesh.edges();
        }
        OP_TAG_FACES => {
            let name = r.read_str()?;
            let faces = session.effective_faces();
            tag_faces(&mut session.mesh, &faces, name)?;
        }
        OP_SET_MATERIAL => {
            let slot = r.read_str()?;
            let faces = session.effective_faces();
            set_material_faces(&mut session.mesh, &faces, slot)?;
        }
        OP_MARK_EDGE_FLAGS => {
            let flag = r.read_u8()?;
            let enable = r.read_u8()? != 0;
            let edges = session.effective_edges();
            mark_edge_flags(&mut session.mesh, &edges, flag, enable);
        }
        OP_TRANSLATE => {
            let delta = r.read_vec3()?;
            let faces = session.effective_faces();
            translate_faces(&mut session.mesh, &faces, delta)?;
        }
        OP_ROTATE => {
            let axis = r.read_u8()?;
            let degrees = r.read_f64()?;
            let has_pivot = r.read_u8()? != 0;
            let pivot = if has_pivot {
                Some(r.read_vec3()?)
            } else {
                None
            };
            let faces = session.effective_faces();
            rotate_faces(&mut session.mesh, &faces, axis, degrees, pivot)?;
        }
        OP_SCALE => {
            let factors = r.read_vec3()?;
            let has_pivot = r.read_u8()? != 0;
            let pivot = if has_pivot {
                Some(r.read_vec3()?)
            } else {
                None
            };
            let faces = session.effective_faces();
            scale_faces(&mut session.mesh, &faces, factors, pivot)?;
        }
        OP_EXTRUDE => {
            let distance = r.read_f64()?;
            let mode = region_mode(r.read_u8()?)?;
            let label_str = r.read_str()?;
            let label = label_id_from_name(&mut session.mesh, label_str);
            let faces = session.effective_faces();
            extrude(&mut session.mesh, &faces, distance, mode, label)?;
            session.sel_faces.clear();
            session.sel_edges.clear();
        }
        OP_INSET => {
            let thickness = r.read_f64()?;
            let mode = region_mode(r.read_u8()?)?;
            let label_str = r.read_str()?;
            let label = label_id_from_name(&mut session.mesh, label_str);
            let faces = session.effective_faces();
            inset(&mut session.mesh, &faces, thickness, mode, label)?;
            session.sel_faces.clear();
            session.sel_edges.clear();
        }
        OP_BEVEL => {
            let width = r.read_f64()?;
            let segments = r.read_u32()?;
            let tolerance = r.read_f64()?;
            let mat = r.read_str()?;
            let tag = r.read_str()?;
            let attr = attribution_from_names(&mut session.mesh, tag, mat);
            let mat_opt = if mat.is_empty() {
                None
            } else {
                Some(attr.material)
            };
            let params = BevelParams {
                width,
                segments,
                material: mat_opt,
                attribution: attr,
                tolerance: if tolerance > 0.0 { tolerance } else { 1e-6 },
            };
            let edges = session.effective_edges();
            bevel_edges(&mut session.mesh, &edges, &params)?;
            session.sel_faces.clear();
            session.sel_edges.clear();
        }
        OP_MIRROR => {
            let axis = r.read_u8()?;
            let weld_distance = r.read_f64()?;
            mirror(&mut session.mesh, axis, weld_distance)?;
            session.sel_faces.clear();
            session.sel_edges.clear();
        }
        OP_SUBDIVIDE => {
            let levels = r.read_u32()?;
            let scheme = SubdivisionScheme::from_u8(r.read_u8()?).ok_or_else(|| {
                KernelError::invalid_value("scheme", "invalid subdivision scheme")
            })?;
            let boundary = SubdivisionBoundary::from_u8(r.read_u8()?).ok_or_else(|| {
                KernelError::invalid_value("boundary", "invalid subdivision boundary")
            })?;
            let raw_crease = r.read_f64()?;
            let crease_sharpness = if raw_crease == 0.0 {
                f64::INFINITY
            } else {
                raw_crease
            };
            let face_budget = r.read_u32()? as usize;
            let faces = session.effective_faces();
            subdivide(
                &mut session.mesh,
                &faces,
                levels,
                scheme,
                boundary,
                crease_sharpness,
                face_budget,
            )?;
            session.sel_faces.clear();
            session.sel_edges.clear();
        }
        OP_OFFSET => {
            let distance = r.read_f64()?;
            let mode = region_mode(r.read_u8()?)?;
            let label_str = r.read_str()?;
            let label = label_id_from_name(&mut session.mesh, label_str);
            let faces = session.effective_faces();
            offset(&mut session.mesh, &faces, distance, mode, label)?;
            session.sel_faces.clear();
            session.sel_edges.clear();
        }
        OP_WELD => {
            let distance = r.read_f64()?;
            weld(&mut session.mesh, distance)?;
            session.sel_faces.clear();
            session.sel_edges.clear();
        }
        OP_FLIP_FACES => {
            let faces = session.effective_faces();
            flip_faces(&mut session.mesh, &faces)?;
        }
        OP_DELETE_FACES => {
            let faces = session.effective_faces();
            delete_faces(&mut session.mesh, &faces)?;
            session.sel_faces.clear();
        }
        OP_BOOLEAN_FXEM => {
            let op = BooleanOp::from_u8(r.read_u8()?)
                .ok_or_else(|| KernelError::invalid_value("op", "invalid boolean op"))?;
            let eps = r.read_f64()?;
            let tool_bytes = r.read_blob()?;
            let tool = decode_fxem(tool_bytes).map_err(|e| {
                KernelError::new(KernelErrorCode::InvalidArgument, "tool", e.message)
            })?;
            let result = boolean_mesh(&session.mesh, &tool, op, eps)?;
            session.mesh = result;
            session.sel_faces.clear();
            session.sel_edges.clear();
        }
        OP_REMESH => {
            let target_edge_length = r.read_f64()?;
            let iterations = r.read_u32()? as usize;
            let smooth_weight = r.read_f64()?;
            let faces = session.effective_faces();
            let opts = RemeshOptions {
                target_edge_length,
                iterations,
                smooth_weight,
                ..RemeshOptions::default()
            };
            isotropic_remesh(&mut session.mesh, &faces, &opts)?;
            session.sel_faces.clear();
        }
        OP_SIMPLIFY => {
            let target_faces = r.read_u32()?;
            let max_error = r.read_f64()?;
            let volume_preserving = r.read_u8()? != 0;
            let faces = session.effective_faces();
            let opts = SimplifyOptions {
                target_faces: if target_faces > 0 {
                    Some(target_faces as usize)
                } else {
                    None
                },
                max_error: if max_error > 0.0 && max_error.is_finite() {
                    Some(max_error)
                } else {
                    None
                },
                volume_preserving,
                ..SimplifyOptions::default()
            };
            qem_simplify(&mut session.mesh, &faces, &opts, &[])?;
            session.sel_faces.clear();
        }
        OP_UV_PROJECT => {
            let mode = ProjectionMode::from_u8(r.read_u8()?)
                .ok_or_else(|| KernelError::invalid_value("mode", "invalid UV projection mode"))?;
            let axis = r.read_u8()?;
            let scale = r.read_f64()?;
            let channel = corner_channel(r.read_u8()?)?;
            let faces = session.effective_faces();
            project_uv(&mut session.mesh, &faces, mode, axis, scale, channel)?;
        }
        OP_UV_UNWRAP => {
            let seams = SeamSource::from_u8(r.read_u8()?)
                .ok_or_else(|| KernelError::invalid_value("seams", "invalid UV seam source"))?;
            let channel = corner_channel(r.read_u8()?)?;
            let faces = session.effective_faces();
            unwrap_uv_lscm(&mut session.mesh, &faces, seams, channel)?;
        }
        OP_UV_PACK => {
            let resolution = r.read_u32()?;
            let padding_texels = r.read_f64()?;
            let normalize_density = r.read_u8()? != 0;
            let allow_rotate = r.read_u8()? != 0;
            let channel = corner_channel(r.read_u8()?)?;
            let faces = session.effective_faces();
            pack_uv_skyline(
                &mut session.mesh,
                &faces,
                resolution,
                padding_texels,
                normalize_density,
                allow_rotate,
                channel,
            )?;
        }
        OP_UV_AUTO => {
            let max_normal_dev_deg = r.read_f64()?;
            let respect_sharp = r.read_u8()? != 0;
            let resolution = r.read_u32()?;
            let padding_texels = r.read_f64()?;
            let allow_rotate = r.read_u8()? != 0;
            let channel = corner_channel(r.read_u8()?)?;
            let faces = session.effective_faces();
            auto_uv(
                &mut session.mesh,
                &faces,
                max_normal_dev_deg,
                respect_sharp,
                resolution,
                padding_texels,
                allow_rotate,
                channel,
            )?;
        }
        OP_EXPORT_FMEX => {
            let options_json = std::str::from_utf8(payload)
                .map_err(|_| malformed("options_json", "invalid UTF-8 JSON"))?;
            let out = export_mesh_from_json(&session.mesh, options_json, None).map_err(|e| {
                KernelError::new(
                    KernelErrorCode::Precondition,
                    "export",
                    format!("{}: {}", e.code, e.message),
                )
            })?;
            blobs.push((BLOB_FMEX, encode_export_packet(&out)));
        }
        OP_EXPORT_FXEM => {
            let names = FxemNames::from_mesh(&session.mesh);
            blobs.push((BLOB_FXEM, encode_fxem(&session.mesh, &names)));
        }
        OP_MESH_STATS => {
            let faces = session.mesh.face_count();
            let verts = session.mesh.vertex_count();
            let edges = session.mesh.edge_count();
            let closed = is_closed(&session.mesh);
            let volume = if closed {
                volume_about(&session.mesh, [0.0, 0.0, 0.0])
            } else {
                0.0
            };
            let json = format!(
                "{{\"faces\":{faces},\"vertices\":{verts},\"edges\":{edges},\"closed\":{closed},\"volume\":{volume:.9}}}"
            );
            blobs.push((BLOB_STATS_JSON, json.into_bytes()));
        }
        _ => {
            return Err(KernelError::unsupported(
                "opcode",
                format!("unsupported FXM1 opcode {opcode}"),
            ));
        }
    }
    Ok(())
}

fn encode_receipt(
    session_handle: u64,
    session: &SessionState,
    blobs: &[(u32, Vec<u8>)],
) -> Vec<u8> {
    let payload_bytes: usize = blobs.iter().map(|(_, b)| 8 + b.len()).sum();
    let mut w = BinWriter::with_capacity(28 + payload_bytes);
    w.push_u32(FXR1_MAGIC);
    w.push_u32(FXM1_VERSION);
    w.push_u64(session_handle);
    w.push_u32(session.mesh.face_count() as u32);
    w.push_u32(session.mesh.vertex_count() as u32);
    w.push_u32(blobs.len() as u32);
    for (kind, bytes) in blobs {
        w.push_u32(*kind);
        w.push_u32(bytes.len() as u32);
        w.push_bytes(bytes);
    }
    w.finish()
}

/// Execute an ephemeral (`session_handle == 0`) `FXM1` batch without touching any shared runtime.
pub fn exec_fxm1_ephemeral(payload: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(payload);
    let magic = r.read_u32()?;
    if magic != FXM1_MAGIC {
        return Err(malformed("magic", "expected FXM1 magic"));
    }
    let version = r.read_u32()?;
    if version != FXM1_VERSION {
        return Err(malformed("version", "unsupported FXM1 version"));
    }
    let session_handle = r.read_u64()?;
    if session_handle != 0 {
        return Err(KernelError::precondition(
            "session_handle",
            "parallel or ephemeral FXM1 batches must use session_handle == 0",
        ));
    }
    let op_count = r.read_u32()?;
    let mut session = SessionState::new();
    let mut blobs = Vec::new();
    for _ in 0..op_count {
        let opcode = r.read_u16()?;
        let _flags = r.read_u16()?;
        let op_len = r.read_u32()? as usize;
        let op_payload = r.read_bytes(op_len)?;
        apply_op(&mut session, opcode, op_payload, &mut blobs)?;
    }
    Ok(encode_receipt(0, &session, &blobs))
}

/// Execute an `FXM1` batch on either an ephemeral (`0`) or retained session handle.
pub fn exec_fxm1(rt: &mut ProtocolRuntime, payload: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(payload);
    let magic = r.read_u32()?;
    if magic != FXM1_MAGIC {
        return Err(malformed("magic", "expected FXM1 magic"));
    }
    let version = r.read_u32()?;
    if version != FXM1_VERSION {
        return Err(malformed("version", "unsupported FXM1 version"));
    }
    let session_handle = r.read_u64()?;
    let op_count = r.read_u32()?;

    let mut ephemeral = if session_handle == 0 {
        Some(SessionState::new())
    } else {
        None
    };

    let session = match ephemeral.as_mut() {
        Some(s) => s,
        None => rt.session_mut(session_handle)?,
    };

    let mut blobs = Vec::new();
    for _ in 0..op_count {
        let opcode = r.read_u16()?;
        let _flags = r.read_u16()?;
        let op_len = r.read_u32()? as usize;
        let op_payload = r.read_bytes(op_len)?;
        apply_op(session, opcode, op_payload, &mut blobs)?;
    }
    Ok(encode_receipt(session_handle, session, &blobs))
}

/// Execute `N` independent ephemeral `FXM1` batches (`FXP1` envelope).
///
/// On native targets, batches execute in parallel across OS threads while preserving
/// exact deterministic input order in the output `FXP1` envelope. On `wasm32`, batches
/// execute sequentially with byte-identical output.
pub fn exec_fxm1_parallel(payload: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(payload);
    let magic = r.read_u32()?;
    if magic != FXP1_MAGIC {
        return Err(malformed("magic", "expected FXP1 magic"));
    }
    let version = r.read_u32()?;
    if version != FXM1_VERSION {
        return Err(malformed("version", "unsupported FXP1 version"));
    }
    let count = r.read_u32()? as usize;
    let mut batches: Vec<&[u8]> = Vec::with_capacity(count);
    for _ in 0..count {
        batches.push(r.read_blob()?);
    }

    let receipts: Vec<Vec<u8>> = run_batches_parallel(&batches)?;

    let total: usize = 12 + receipts.iter().map(|b| 4 + b.len()).sum::<usize>();
    let mut w = BinWriter::with_capacity(total);
    w.push_u32(FXP1_MAGIC);
    w.push_u32(FXM1_VERSION);
    w.push_u32(receipts.len() as u32);
    for rec in &receipts {
        w.push_u32(rec.len() as u32);
        w.push_bytes(rec);
    }
    Ok(w.finish())
}

#[cfg(target_arch = "wasm32")]
fn run_batches_parallel(batches: &[&[u8]]) -> Result<Vec<Vec<u8>>, KernelError> {
    let mut out = Vec::with_capacity(batches.len());
    for batch in batches {
        out.push(exec_fxm1_ephemeral(batch)?);
    }
    Ok(out)
}

#[cfg(not(target_arch = "wasm32"))]
fn run_batches_parallel(batches: &[&[u8]]) -> Result<Vec<Vec<u8>>, KernelError> {
    let n = batches.len();
    if n <= 1 {
        return batches.iter().map(|b| exec_fxm1_ephemeral(b)).collect();
    }
    let max_threads = std::thread::available_parallelism()
        .map(|p| p.get())
        .unwrap_or(1)
        .min(n);
    if max_threads <= 1 {
        return batches.iter().map(|b| exec_fxm1_ephemeral(b)).collect();
    }

    let chunk_size = n.div_ceil(max_threads);
    let results: Vec<Result<Vec<Vec<u8>>, KernelError>> = std::thread::scope(|scope| {
        let handles: Vec<_> = batches
            .chunks(chunk_size)
            .map(|chunk| {
                scope.spawn(move || {
                    let mut local = Vec::with_capacity(chunk.len());
                    for batch in chunk {
                        local.push(exec_fxm1_ephemeral(batch)?);
                    }
                    Ok(local)
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| {
                h.join().unwrap_or_else(|_| {
                    Err(KernelError::new(
                        KernelErrorCode::Internal,
                        "parallel",
                        "modeling worker thread panicked",
                    ))
                })
            })
            .collect()
    });

    let mut out = Vec::with_capacity(n);
    for chunk_res in results {
        out.extend(chunk_res?);
    }
    Ok(out)
}
