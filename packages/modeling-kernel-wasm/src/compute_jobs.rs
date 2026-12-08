//! Zero-copy C-ABI WASM exports for Region2D, UV seam-island/orientation helpers,
//! and FXEM-direct compute jobs (`boolean`, `cavity_fault`, `remesh`, `subdivide`,
//! `skin.bind`, `voxel`).

use std::collections::HashSet;

use crate::kernel_status;
use forgeax_modeling_kernel::dmath;
use forgeax_modeling_kernel::mesh::{CornerChannelKind, EditMesh};
use forgeax_modeling_kernel::ops::bevel_full::BevelError;
use forgeax_modeling_kernel::ops::boolean_job::{BooleanJobOp, CavityFault, CavityFaultKind};
use forgeax_modeling_kernel::ops::fxem_jobs::{
    cavity_fault_fxem, cavity_fault_mesh, run_boolean_fxem_job, run_boolean_mesh_job,
    run_remesh_fxem_job, run_remesh_mesh_job, run_skin_bind_fxem_job, run_subdivide_fxem_job,
    run_voxel_fxem_job, run_voxel_mesh_job, run_voxel_sdf_to_mesh_job, FxemJobError,
    SkinBindFxemJobParams, SubdivideFxemJobParams, VoxelFxemJobParams, VoxelFxemOp,
    VoxelMeshJobOutputKind,
};
use forgeax_modeling_kernel::ops::region2d::{
    run_region, CapStyle, JoinStyle, RegionJobParams, RegionOp,
};
use forgeax_modeling_kernel::ops::remesh_job::{
    RemeshConstraintLevel, RemeshDirectionGuides, RemeshJobConstraints, RemeshJobDirection,
    RemeshJobOp, RemeshJobParams, RemeshQuadricKind,
};
use forgeax_modeling_kernel::ops::remesh_query::{Flow as RemeshFlow, RemeshGuide};
use forgeax_modeling_kernel::ops::subdivide::{SubdivisionBoundary, SubdivisionScheme};
use forgeax_modeling_kernel::ops::voxel::VoxelSign;
use forgeax_modeling_kernel::skin::SkinBone;
use forgeax_modeling_kernel::solve::sparse_full::WorkBudget;
use forgeax_modeling_kernel::uv::fxem::FxemNames;
use forgeax_modeling_kernel::uv::unwrap_full::{channel_islands_for_seams, orientation_2d_vec};

unsafe fn read_u8_slice<'a>(ptr: u32, len: u32) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u8, len as usize)
    }
}

unsafe fn read_f64_slice<'a>(ptr: u32, len: u32) -> &'a [f64] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const f64, len as usize)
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
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "\"Infinity\"".to_string()
        } else {
            "\"-Infinity\"".to_string()
        }
    } else {
        "\"NaN\"".to_string()
    }
}

fn serialize_bevel_err(be: &BevelError) -> Vec<u8> {
    let hint = match &be.hint {
        Some(h) => json_escape(h),
        None => "null".to_string(),
    };
    format!(
        "{{\"code\":{},\"message\":{},\"detail\":{},\"hint\":{}}}",
        json_escape(be.code),
        json_escape(&be.message),
        be.detail_json,
        hint
    )
    .into_bytes()
}

fn pack_json_and_payload(json: &str, payload: &[u8]) -> Vec<u8> {
    let jb = json.as_bytes();
    let mut out = Vec::with_capacity(4 + jb.len() + payload.len());
    out.extend_from_slice(&(jb.len() as u32).to_le_bytes());
    out.extend_from_slice(jb);
    out.extend_from_slice(payload);
    out
}

fn pack_handle_json_and_payload(handle: u64, json: &str, payload: &[u8]) -> Vec<u8> {
    let jb = json.as_bytes();
    let mut out = Vec::with_capacity(8 + 4 + jb.len() + payload.len());
    out.extend_from_slice(&handle.to_le_bytes());
    out.extend_from_slice(&(jb.len() as u32).to_le_bytes());
    out.extend_from_slice(jb);
    out.extend_from_slice(payload);
    out
}

fn fmt_json_string_array(items: &[String]) -> String {
    let escaped: Vec<String> = items.iter().map(|s| json_escape(s)).collect();
    format!("[{}]", escaped.join(","))
}

fn fmt_mesh_names_json(mesh: &EditMesh) -> String {
    let names = FxemNames::from_mesh(mesh);
    format!(
        "{{\"labels\":{},\"materials\":{},\"tags\":{},\"roles\":{}}}",
        fmt_json_string_array(&names.labels),
        fmt_json_string_array(&names.materials),
        fmt_json_string_array(&names.tags),
        fmt_json_string_array(&names.roles),
    )
}

fn append_json_fields(base_obj_json: &str, extra_fields: &str) -> String {
    let trimmed = base_obj_json.trim_end();
    if let Some(prefix) = trimmed.strip_suffix('}') {
        if prefix.trim_end().ends_with('{') {
            format!("{prefix}{extra_fields}}}")
        } else {
            format!("{prefix},{extra_fields}}}")
        }
    } else {
        base_obj_json.to_string()
    }
}

fn format_cavity_fault_json(fault: Option<CavityFault>) -> String {
    match fault {
        None => "{\"fault\":null}".to_string(),
        Some(f) => {
            let kind = match f.kind {
                CavityFaultKind::Flat => "flat",
                CavityFaultKind::Touching => "touching",
                CavityFaultKind::Orphan => "orphan",
                CavityFaultKind::Crossing => "crossing",
                CavityFaultKind::Nested => "nested",
            };
            format!(
                "{{\"fault\":{{\"kind\":{},\"component\":{},\"polygons\":{}}}}}",
                json_escape(kind),
                f.component,
                f.polygons
            )
        }
    }
}

/// Pack `[u32 json_len][utf8 json metadata][u32 out_count][u32 out_len_0..][out_bytes_0..]`.
fn pack_fxem_job_response(metadata_json: &str, outputs: &[&[u8]]) -> Vec<u8> {
    let jb = metadata_json.as_bytes();
    let payload_total: usize = outputs.iter().map(|b| b.len()).sum();
    let mut out = Vec::with_capacity(4 + jb.len() + 4 + outputs.len() * 4 + payload_total);
    out.extend_from_slice(&(jb.len() as u32).to_le_bytes());
    out.extend_from_slice(jb);
    out.extend_from_slice(&(outputs.len() as u32).to_le_bytes());
    for buf in outputs {
        out.extend_from_slice(&(buf.len() as u32).to_le_bytes());
    }
    for buf in outputs {
        out.extend_from_slice(buf);
    }
    out
}

fn i32_slice_to_le_bytes(vals: &[i32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vals.len() * 4);
    for &v in vals {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

struct BinReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], FxemJobError> {
        let end = self.pos.checked_add(n).ok_or_else(|| {
            FxemJobError::invalid_arg("binary payload length overflow", "{}".to_string(), None)
        })?;
        if end > self.data.len() {
            return Err(FxemJobError::invalid_arg(
                "truncated binary payload",
                format!(
                    "{{\"pos\":{},\"need\":{},\"len\":{}}}",
                    self.pos,
                    n,
                    self.data.len()
                ),
                None,
            ));
        }
        let s = &self.data[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    fn u8(&mut self) -> Result<u8, FxemJobError> {
        Ok(self.take(1)?[0])
    }

    fn u32(&mut self) -> Result<u32, FxemJobError> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn i32(&mut self) -> Result<i32, FxemJobError> {
        let b = self.take(4)?;
        Ok(i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn f64(&mut self) -> Result<f64, FxemJobError> {
        let b = self.take(8)?;
        Ok(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn vec3(&mut self) -> Result<[f64; 3], FxemJobError> {
        Ok([self.f64()?, self.f64()?, self.f64()?])
    }

    fn i32_vec(&mut self, count: usize) -> Result<Vec<i32>, FxemJobError> {
        let byte_len = count.checked_mul(4).ok_or_else(|| {
            FxemJobError::invalid_arg("i32 vector length overflow", "{}".to_string(), None)
        })?;
        let bytes = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for ch in bytes.chunks_exact(4) {
            out.push(i32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]));
        }
        Ok(out)
    }

    fn bytes_with_u32_len(&mut self) -> Result<&'a [u8], FxemJobError> {
        let len = self.u32()? as usize;
        self.take(len)
    }
}

// =========================================================================
// 1. Region2D Execution
// =========================================================================

/// Execute a 2D region job (`union`, `difference`, `intersection`, `xor`, `offset`, `stroke`).
/// Input packet:
/// `[op u8][join u8][cap u8][flags u8][delta f64][tolerance f64][miter_limit f64][arc_tolerance f64][work_budget f64][input_count u32][input_lens u32[input_count]][concatenated region bytes]`
/// Output in `last_blob`: `[u32 json_len][utf8 json {provenance, metrics, workUnits}][output_bytes]`.
#[no_mangle]
pub extern "C" fn mk_region2d_exec(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let run = || -> Result<Vec<u8>, FxemJobError> {
            let mut r = BinReader::new(bytes);
            let op_code = r.u8()?;
            let join_code = r.u8()?;
            let cap_code = r.u8()?;
            let flags = r.u8()?;
            let raw_delta = r.f64()?;
            let tolerance = r.f64()?;
            let raw_miter_limit = r.f64()?;
            let raw_arc_tolerance = r.f64()?;
            let work_budget = r.f64()?;
            let input_count = r.u32()? as usize;

            let op = RegionOp::from_u8(op_code).ok_or_else(|| {
                FxemJobError::invalid_arg(
                    "invalid region operation",
                    format!("{{\"operation\":{op_code}}}"),
                    None,
                )
            })?;
            let join = if join_code == 255 {
                None
            } else {
                Some(JoinStyle::from_u8(join_code).ok_or_else(|| {
                    FxemJobError::invalid_arg(
                        "invalid join style",
                        format!("{{\"join\":{join_code}}}"),
                        None,
                    )
                })?)
            };
            let cap = if cap_code == 255 {
                None
            } else {
                Some(CapStyle::from_u8(cap_code).ok_or_else(|| {
                    FxemJobError::invalid_arg(
                        "invalid cap style",
                        format!("{{\"cap\":{cap_code}}}"),
                        None,
                    )
                })?)
            };

            let mut lens = Vec::with_capacity(input_count);
            for _ in 0..input_count {
                lens.push(r.u32()? as usize);
            }
            let mut input_slices: Vec<&[u8]> = Vec::with_capacity(input_count);
            for len in lens {
                input_slices.push(r.take(len)?);
            }

            let params = RegionJobParams {
                operation: op,
                tolerance,
                delta: if (flags & 1) != 0 {
                    Some(raw_delta)
                } else {
                    None
                },
                join,
                cap,
                miter_limit: if (flags & 2) != 0 {
                    Some(raw_miter_limit)
                } else {
                    None
                },
                arc_tolerance: if (flags & 4) != 0 {
                    Some(raw_arc_tolerance)
                } else {
                    None
                },
            };
            let mut work = WorkBudget::new(work_budget);
            let out = run_region(&input_slices, &params, &mut work).map_err(FxemJobError::from)?;
            let json = format!(
                "{{\"provenance\":{},\"metrics\":{},\"workUnits\":{}}}",
                out.provenance_json(),
                out.metrics_json(),
                json_f64(out.work_units)
            );
            Ok(pack_json_and_payload(&json, &out.output_bytes))
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(e) => {
                rt.last_blob = e.to_json().into_bytes();
                Ok(1)
            }
        }
    })
}

// =========================================================================
// 2. UV Helpers (Compact Seam Islands & 2D Orientation)
// =========================================================================

/// Compact UV island partition for seam visibility auditing over a live `EditMesh`.
/// Output in `last_blob`:
/// `[face_count u32][island_count u32][face_island i32[face_count]][island_face_counts u32[island_count]][island_uv_bounds f64[4*island_count]][boundary_offsets u32[island_count+1]][boundary_halves i32[total]]`.
#[no_mangle]
pub extern "C" fn mk_uv_channel_islands_compact(mesh_handle: u64, channel_id: u8) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let Some(channel) = CornerChannelKind::from_id(channel_id) else {
            rt.last_blob = serialize_bevel_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid corner channel".to_string(),
                detail_json: format!("{{\"channel\":{channel_id}}}"),
                hint: None,
            });
            return Ok(1);
        };
        let res = {
            let mesh = rt.mesh(mesh_handle)?;
            channel_islands_for_seams(mesh, channel)
        };
        match res {
            Ok(compact) => {
                let face_count = compact.face_island.len();
                let island_count = compact.island_face_counts.len();
                let total_boundary: usize =
                    compact.boundary_halves.iter().map(|v| v.len()).sum();
                let byte_cap = 8
                    + face_count * 4
                    + island_count * 4
                    + island_count * 32
                    + (island_count + 1) * 4
                    + total_boundary * 4;
                let mut blob = Vec::with_capacity(byte_cap);
                blob.extend_from_slice(&(face_count as u32).to_le_bytes());
                blob.extend_from_slice(&(island_count as u32).to_le_bytes());
                for &fi in &compact.face_island {
                    blob.extend_from_slice(&fi.to_le_bytes());
                }
                for &cnt in &compact.island_face_counts {
                    blob.extend_from_slice(&cnt.to_le_bytes());
                }
                for b in &compact.island_uv_bounds {
                    for &v in b {
                        blob.extend_from_slice(&v.to_le_bytes());
                    }
                }
                let mut offset = 0u32;
                blob.extend_from_slice(&offset.to_le_bytes());
                for bh in &compact.boundary_halves {
                    offset = offset.wrapping_add(bh.len() as u32);
                    blob.extend_from_slice(&offset.to_le_bytes());
                }
                for bh in &compact.boundary_halves {
                    for &h in bh {
                        blob.extend_from_slice(&h.to_le_bytes());
                    }
                }
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                Ok(1)
            }
        }
    })
}

/// Minimal-area bounding rectangle 2D orientation for `points_uv: &[f64]` (`2 * point_count`).
/// Writes `[dx, dy, angle]` (3 `f64` = 24 bytes) into `last_blob`.
#[no_mangle]
pub extern "C" fn mk_uv_orientation_2d(points_ptr: u32, point_count: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let pts = unsafe { read_f64_slice(points_ptr, point_count.saturating_mul(2)) };
        let d = orientation_2d_vec(pts);
        let angle = dmath::atan2(d[1], d[0]);
        let mut blob = Vec::with_capacity(24);
        blob.extend_from_slice(&d[0].to_le_bytes());
        blob.extend_from_slice(&d[1].to_le_bytes());
        blob.extend_from_slice(&angle.to_le_bytes());
        rt.last_blob = blob;
        Ok(0)
    })
}

// =========================================================================
// 3. FXEM-Direct Compute Jobs (Boolean, Cavity Fault, Remesh, Subdivide, Skin Bind, Voxel)
// =========================================================================

/// Direct FXEM-in / FXEM-out `boolean` job.
/// Input packet: `[op u8][tolerance f64][work_budget f64][len_a u32][fxem_a][len_b u32][fxem_b]`.
/// Output: `[u32 json_len][metadata json][u32 out_count][u32 lens...][blobs...]`,
/// where each output `k` emits 4 consecutive blobs: `[fxem_k, prov_operand_k (u8), prov_face_k (i32 LE), prov_tri_k (i32 LE)]`.
#[no_mangle]
pub extern "C" fn mk_fxem_boolean_job(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let run = || -> Result<Vec<u8>, FxemJobError> {
            let mut r = BinReader::new(bytes);
            let op_code = r.u8()?;
            let tolerance = r.f64()?;
            let work_budget = r.f64()?;
            let fxem_a = r.bytes_with_u32_len()?;
            let fxem_b = r.bytes_with_u32_len()?;
            let op = BooleanJobOp::from_u8(op_code).ok_or_else(|| {
                FxemJobError::invalid_arg(
                    "invalid boolean operation",
                    format!("{{\"operation\":{op_code}}}"),
                    None,
                )
            })?;
            let out = run_boolean_fxem_job(fxem_a, fxem_b, op, tolerance, work_budget)?;
            let mut owned_prov: Vec<(Vec<u8>, Vec<u8>)> = Vec::with_capacity(out.provenance.len());
            for p in &out.provenance {
                owned_prov.push((
                    i32_slice_to_le_bytes(&p.face),
                    i32_slice_to_le_bytes(&p.triangle),
                ));
            }
            let mut slices: Vec<&[u8]> = Vec::with_capacity(out.outputs.len() * 4);
            for k in 0..out.outputs.len() {
                slices.push(&out.outputs[k]);
                slices.push(&out.provenance[k].operand);
                slices.push(&owned_prov[k].0);
                slices.push(&owned_prov[k].1);
            }
            Ok(pack_fxem_job_response(&out.metadata_json, &slices))
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(e) => {
                rt.last_blob = e.to_json().into_bytes();
                Ok(1)
            }
        }
    })
}

/// Direct FXEM-in cavity fault check.
/// Input packet: `[eps f64][work_budget f64][fxem_len u32][fxem_bytes]`.
/// Output: `[u32 json_len][{"fault":null | {"kind":...,"component":...,"polygons":...}}][u32 0]`.
#[no_mangle]
pub extern "C" fn mk_fxem_cavity_fault(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let run = || -> Result<Vec<u8>, FxemJobError> {
            let mut r = BinReader::new(bytes);
            let eps = r.f64()?;
            let work_budget = r.f64()?;
            let fxem = r.bytes_with_u32_len()?;
            let fault = cavity_fault_fxem(fxem, eps, work_budget)?;
            let json = format_cavity_fault_json(fault);
            Ok(pack_fxem_job_response(&json, &[]))
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(e) => {
                rt.last_blob = e.to_json().into_bytes();
                Ok(1)
            }
        }
    })
}

fn decode_remesh_params(r: &mut BinReader<'_>) -> Result<(RemeshJobParams, f64), FxemJobError> {
    let op_code = r.u8()?;
    let operation = RemeshJobOp::from_u8(op_code).ok_or_else(|| {
        FxemJobError::invalid_arg(
            "invalid remesh operation",
            format!("{{\"operation\":{op_code}}}"),
            None,
        )
    })?;
    let constraints = RemeshJobConstraints {
        boundary: RemeshConstraintLevel::from_u8(r.u8()?),
        sharp: RemeshConstraintLevel::from_u8(r.u8()?),
        seam: RemeshConstraintLevel::from_u8(r.u8()?),
        material: RemeshConstraintLevel::from_u8(r.u8()?),
        label: RemeshConstraintLevel::from_u8(r.u8()?),
    };
    let quadric = RemeshQuadricKind::from_u8(r.u8()?);
    let work_budget = r.f64()?;
    let faces = if r.u8()? != 0 {
        let n = r.u32()? as usize;
        Some(r.i32_vec(n)?)
    } else {
        None
    };
    let target_faces = if r.u8()? != 0 {
        Some(r.u32()? as usize)
    } else {
        None
    };
    let max_error = if r.u8()? != 0 { Some(r.f64()?) } else { None };
    let clearance = if r.u8()? != 0 { Some(r.f64()?) } else { None };
    let max_aspect = if r.u8()? != 0 { Some(r.f64()?) } else { None };
    let max_valence = if r.u8()? != 0 {
        Some(r.u32()? as usize)
    } else {
        None
    };
    let eye_count = r.u32()? as usize;
    let mut silhouette_eyes = Vec::with_capacity(eye_count);
    for _ in 0..eye_count {
        silhouette_eyes.push(r.vec3()?);
    }
    let silhouette_weight = if r.u8()? != 0 { Some(r.f64()?) } else { None };
    let target_edge_length = if r.u8()? != 0 { Some(r.f64()?) } else { None };
    let adaptive = if r.u8()? != 0 {
        let error = r.f64()?;
        let min_edge = r.f64()?;
        Some((error, min_edge))
    } else {
        None
    };
    let iterations = if r.u8()? != 0 {
        Some(r.u32()? as usize)
    } else {
        None
    };
    let smoothing = if r.u8()? != 0 { Some(r.f64()?) } else { None };
    let dir_mode = r.u8()?;
    let direction = if dir_mode == 0 {
        None
    } else {
        let anisotropy = r.f64()?;
        let c_count = r.u32()? as usize;
        let constrain = r.i32_vec(c_count)?;
        let guides = if dir_mode == 1 {
            RemeshDirectionGuides::Principal
        } else {
            let g_count = r.u32()? as usize;
            let mut list = Vec::with_capacity(g_count);
            for _ in 0..g_count {
                let g_faces = if r.u8()? != 0 {
                    let fn_cnt = r.u32()? as usize;
                    let vec = r.i32_vec(fn_cnt)?;
                    Some(vec.into_iter().collect::<HashSet<i32>>())
                } else {
                    None
                };
                let g_aniso = if r.u8()? != 0 { Some(r.f64()?) } else { None };
                let flow_kind = r.u8()?;
                let flow = match flow_kind {
                    0 => RemeshFlow::Along(r.vec3()?),
                    1 => {
                        let axis = r.vec3()?;
                        let center = r.vec3()?;
                        RemeshFlow::Around { axis, center }
                    }
                    2 => RemeshFlow::From(r.vec3()?),
                    3 => {
                        let pt_cnt = r.u32()? as usize;
                        let mut pts = Vec::with_capacity(pt_cnt);
                        for _ in 0..pt_cnt {
                            pts.push(r.vec3()?);
                        }
                        RemeshFlow::Curve(pts)
                    }
                    _ => {
                        return Err(FxemJobError::invalid_arg(
                            "invalid remesh guide flow kind",
                            format!("{{\"flowKind\":{flow_kind}}}"),
                            None,
                        ));
                    }
                };
                list.push(RemeshGuide {
                    faces: g_faces,
                    flow,
                    anisotropy: g_aniso,
                });
            }
            RemeshDirectionGuides::Guides(list)
        };
        Some(RemeshJobDirection {
            guides,
            anisotropy,
            constrain,
        })
    };
    Ok((
        RemeshJobParams {
            operation,
            faces,
            constraints,
            quadric,
            target_faces,
            max_error,
            clearance,
            max_aspect,
            max_valence,
            silhouette_eyes,
            silhouette_weight,
            target_edge_length,
            adaptive,
            iterations,
            smoothing,
            direction,
        },
        work_budget,
    ))
}

/// Direct FXEM-in / FXEM-out `remesh` job (`simplify`, `isotropic`, `tiling`).
/// Output: `[u32 json_len][metadata json][u32 2][len0][len1][fxem_out][face_provenance i32 LE]`.
#[no_mangle]
pub extern "C" fn mk_fxem_remesh_job(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let run = || -> Result<Vec<u8>, FxemJobError> {
            let mut r = BinReader::new(bytes);
            let (params, work_budget) = decode_remesh_params(&mut r)?;
            let fxem = r.bytes_with_u32_len()?;
            let out = run_remesh_fxem_job(fxem, &params, work_budget)?;
            let prov_bytes = i32_slice_to_le_bytes(&out.face_provenance);
            Ok(pack_fxem_job_response(
                &out.metadata_json,
                &[&out.output, &prov_bytes],
            ))
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(e) => {
                rt.last_blob = e.to_json().into_bytes();
                Ok(1)
            }
        }
    })
}

/// Direct FXEM-in / FXEM-out `subdivide` job.
/// Output: `[u32 json_len][metadata json][u32 2][len0][len1][fxem_out][face_provenance i32 LE]`.
#[no_mangle]
pub extern "C" fn mk_fxem_subdivide_job(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let run = || -> Result<Vec<u8>, FxemJobError> {
            let mut r = BinReader::new(bytes);
            let levels = r.u32()?;
            let scheme_code = r.u8()?;
            let boundary_code = r.u8()?;
            let crease_sharpness = if r.u8()? != 0 { Some(r.f64()?) } else { None };
            let tolerance = if r.u8()? != 0 { Some(r.f64()?) } else { None };
            let work_budget = r.f64()?;
            let faces = if r.u8()? != 0 {
                let n = r.u32()? as usize;
                Some(r.i32_vec(n)?)
            } else {
                None
            };
            let fxem = r.bytes_with_u32_len()?;
            let scheme = SubdivisionScheme::from_u8(scheme_code).ok_or_else(|| {
                FxemJobError::invalid_arg(
                    "invalid subdivision scheme",
                    format!("{{\"scheme\":{scheme_code}}}"),
                    None,
                )
            })?;
            let boundary = SubdivisionBoundary::from_u8(boundary_code).ok_or_else(|| {
                FxemJobError::invalid_arg(
                    "invalid subdivision boundary",
                    format!("{{\"boundary\":{boundary_code}}}"),
                    None,
                )
            })?;
            let params = SubdivideFxemJobParams {
                faces,
                levels,
                scheme,
                boundary,
                crease_sharpness,
                tolerance,
            };
            let out = run_subdivide_fxem_job(fxem, &params, work_budget)?;
            let prov_bytes = i32_slice_to_le_bytes(&out.face_provenance);
            Ok(pack_fxem_job_response(
                &out.metadata_json,
                &[&out.output, &prov_bytes],
            ))
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(e) => {
                rt.last_blob = e.to_json().into_bytes();
                Ok(1)
            }
        }
    })
}

/// Direct FXEM-in `skin.bind` job.
/// Output: `[u32 json_len][metadata json][u32 2][len0][len1][joints u16 LE][weights f32 LE]`.
#[no_mangle]
pub extern "C" fn mk_fxem_skin_bind_job(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let run = || -> Result<Vec<u8>, FxemJobError> {
            let mut r = BinReader::new(bytes);
            let resolution = r.i32()?;
            let stiffness = r.f64()?;
            let smoothing = r.i32()?;
            let smoothing_strength = r.f64()?;
            let max_influences = r.i32()?;
            let prune = r.f64()?;
            let work_budget = r.f64()?;
            let bone_count = r.u32()? as usize;
            let mut bones = Vec::with_capacity(bone_count);
            for _ in 0..bone_count {
                let root = r.vec3()?;
                let tip_count = r.u32()? as usize;
                let mut tips = Vec::with_capacity(tip_count);
                for _ in 0..tip_count {
                    tips.push(r.vec3()?);
                }
                bones.push(SkinBone { root, tips });
            }
            let pin_len = r.u32()? as usize;
            let pins = r.i32_vec(pin_len)?;
            let fxem = r.bytes_with_u32_len()?;
            let params = SkinBindFxemJobParams {
                bones,
                pins,
                resolution,
                stiffness,
                smoothing,
                smoothing_strength,
                max_influences,
                prune,
            };
            let out = run_skin_bind_fxem_job(fxem, &params, work_budget)?;
            Ok(pack_fxem_job_response(
                &out.metadata_json,
                &[&out.joints_bytes, &out.weights_bytes],
            ))
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(e) => {
                rt.last_blob = e.to_json().into_bytes();
                Ok(1)
            }
        }
    })
}

fn decode_voxel_params(r: &mut BinReader<'_>) -> Result<(VoxelFxemJobParams, f64), FxemJobError> {
    let op_code = r.u8()?;
    let sign_code = r.u8()?;
    let sharp = r.u8()? != 0;
    let voxel_size = r.f64()?;
    let band = r.u32()?;
    let radius = r.f64()?;
    let distance = r.f64()?;
    let iso = r.f64()?;
    let smooth = r.u32()? as usize;
    let work_budget = r.f64()?;
    let faces = if r.u8()? != 0 {
        let n = r.u32()? as usize;
        Some(r.i32_vec(n)?)
    } else {
        None
    };
    let operation = VoxelFxemOp::from_u8(op_code).ok_or_else(|| {
        FxemJobError::invalid_arg(
            "invalid voxel operation",
            format!("{{\"operation\":{op_code}}}"),
            None,
        )
    })?;
    let sign = match sign_code {
        0 => VoxelSign::Winding,
        1 => VoxelSign::Parity,
        _ => {
            return Err(FxemJobError::invalid_arg(
                "invalid voxel sign mode",
                format!("{{\"sign\":{sign_code}}}"),
                None,
            ));
        }
    };
    Ok((
        VoxelFxemJobParams {
            operation,
            faces,
            voxel_size,
            band,
            sign,
            radius,
            distance,
            iso,
            smooth,
            sharp,
        },
        work_budget,
    ))
}

/// Direct FXEM/FXSD-in / FXEM/FXSD-out `voxel` job.
/// Output: `[u32 json_len][metadata json][u32 out_count (1 for Sdf, 2 for surface ops)][lens...][output_bytes][optional face_provenance i32 LE]`.
#[no_mangle]
pub extern "C" fn mk_fxem_voxel_job(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let run = || -> Result<Vec<u8>, FxemJobError> {
            let mut r = BinReader::new(bytes);
            let (params, work_budget) = decode_voxel_params(&mut r)?;
            let input_0 = r.bytes_with_u32_len()?;
            let input_1 = if r.u8()? != 0 {
                Some(r.bytes_with_u32_len()?)
            } else {
                None
            };
            let out = run_voxel_fxem_job(input_0, input_1, &params, work_budget)?;
            match out.face_provenance {
                Some(ref prov) => {
                    let prov_bytes = i32_slice_to_le_bytes(prov);
                    Ok(pack_fxem_job_response(
                        &out.metadata_json,
                        &[&out.output, &prov_bytes],
                    ))
                }
                None => Ok(pack_fxem_job_response(&out.metadata_json, &[&out.output])),
            }
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(e) => {
                rt.last_blob = e.to_json().into_bytes();
                Ok(1)
            }
        }
    })
}

// =========================================================================
// 4. Zero-Roundtrip Handle-Based Compute Jobs (Boolean, Cavity Fault, Remesh, Voxel)
// =========================================================================

fn exec_mesh_boolean_job(
    rt: &mut crate::KernelRuntime,
    target_handle: u64,
    operand_handle: u64,
    bytes: &[u8],
) -> Result<i32, forgeax_modeling_kernel::error::KernelError> {
    rt.clear_error();
    let parsed = (|| -> Result<(BooleanJobOp, f64, f64), FxemJobError> {
        let mut r = BinReader::new(bytes);
        let op_code = r.u8()?;
        let tolerance = r.f64()?;
        let work_budget = r.f64()?;
        let op = BooleanJobOp::from_u8(op_code).ok_or_else(|| {
            FxemJobError::invalid_arg(
                "invalid boolean operation",
                format!("{{\"operation\":{op_code}}}"),
                None,
            )
        })?;
        Ok((op, tolerance, work_budget))
    })();
    let (op, tolerance, work_budget) = match parsed {
        Ok(v) => v,
        Err(e) => {
            rt.last_blob = e.to_json().into_bytes();
            return Ok(1);
        }
    };
    let result = {
        let target = rt.mesh(target_handle)?;
        let operand = rt.mesh(operand_handle)?;
        run_boolean_mesh_job(target, operand, op, tolerance, work_budget)
    };
    match result {
        Ok(out) => {
            let mut handles = Vec::with_capacity(out.outputs.len());
            let mut names_list = Vec::with_capacity(out.outputs.len());
            for mesh in out.outputs {
                names_list.push(fmt_mesh_names_json(&mesh));
                handles.push(rt.meshes.insert(mesh).0);
            }
            let first_handle = handles.first().copied().unwrap_or(0);
            let first_names = names_list.first().cloned().unwrap_or_else(|| {
                "{\"labels\":[\"\"],\"materials\":[\"Default\"],\"tags\":[],\"roles\":[\"\"]}"
                    .to_string()
            });
            let extra = format!(
                "\"names\":{},\"outputNames\":[{}]",
                first_names,
                names_list.join(",")
            );
            let json = append_json_fields(&out.metadata_json, &extra);

            let mut owned_prov: Vec<(Vec<u8>, Vec<u8>)> =
                Vec::with_capacity(out.provenance.len());
            for p in &out.provenance {
                owned_prov.push((
                    i32_slice_to_le_bytes(&p.face),
                    i32_slice_to_le_bytes(&p.triangle),
                ));
            }
            let mut slices: Vec<&[u8]> = Vec::with_capacity(out.provenance.len() * 3);
            for k in 0..out.provenance.len() {
                slices.push(&out.provenance[k].operand);
                slices.push(&owned_prov[k].0);
                slices.push(&owned_prov[k].1);
            }
            let prov_total: usize = slices.iter().map(|b| b.len()).sum();
            let mut payload =
                Vec::with_capacity(4 + handles.len() * 8 + 4 + slices.len() * 4 + prov_total);
            payload.extend_from_slice(&(handles.len() as u32).to_le_bytes());
            for h in &handles {
                payload.extend_from_slice(&h.to_le_bytes());
            }
            payload.extend_from_slice(&(slices.len() as u32).to_le_bytes());
            for buf in &slices {
                payload.extend_from_slice(&(buf.len() as u32).to_le_bytes());
            }
            for buf in &slices {
                payload.extend_from_slice(buf);
            }
            rt.last_blob = pack_handle_json_and_payload(first_handle, &json, &payload);
            Ok(0)
        }
        Err(e) => {
            rt.last_blob = e.to_json().into_bytes();
            Ok(1)
        }
    }
}

/// Handle-based `boolean` job (`union`, `difference`, `intersection`, `split`).
/// Input params packet: `[op u8][tolerance f64][work_budget f64]`.
/// Output in `last_blob` on `0`:
/// `[first_handle u64 LE][json_len u32 LE][json][output_count u32 LE][handles u64 LE * output_count][blob_count u32 LE][blob_lens u32 LE * blob_count][blobs...]`,
/// where `json` includes `names` (output 0) and `outputNames` (all outputs), and each output `k` emits
/// 3 provenance blobs: `[prov_operand_k (u8), prov_face_k (i32 LE), prov_tri_k (i32 LE)]`.
#[no_mangle]
pub extern "C" fn mk_mesh_boolean_job(
    target_handle: u64,
    operand_handle: u64,
    params_ptr: u32,
    params_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        exec_mesh_boolean_job(rt, target_handle, operand_handle, bytes)
    })
}

fn exec_mesh_cavity_fault(
    rt: &mut crate::KernelRuntime,
    mesh_handle: u64,
    bytes: &[u8],
) -> Result<i32, forgeax_modeling_kernel::error::KernelError> {
    rt.clear_error();
    let parsed = (|| -> Result<(f64, f64), FxemJobError> {
        let mut r = BinReader::new(bytes);
        let eps = r.f64()?;
        let work_budget = r.f64()?;
        Ok((eps, work_budget))
    })();
    let (eps, work_budget) = match parsed {
        Ok(v) => v,
        Err(e) => {
            rt.last_blob = e.to_json().into_bytes();
            return Ok(1);
        }
    };
    let fault = {
        let mesh = rt.mesh(mesh_handle)?;
        cavity_fault_mesh(mesh, eps, work_budget)
    };
    match fault {
        Ok(f) => {
            let json = format_cavity_fault_json(f);
            rt.last_blob = pack_json_and_payload(&json, &[]);
            Ok(0)
        }
        Err(e) => {
            rt.last_blob = e.to_json().into_bytes();
            Ok(1)
        }
    }
}

/// Handle-based cavity fault check.
/// Input params packet: `[eps f64][work_budget f64]`.
/// Output in `last_blob` on `0`: `[json_len u32 LE][{"fault":null | {"kind":...,"component":...,"polygons":...}}]`.
#[no_mangle]
pub extern "C" fn mk_mesh_cavity_fault(
    mesh_handle: u64,
    params_ptr: u32,
    params_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        exec_mesh_cavity_fault(rt, mesh_handle, bytes)
    })
}

fn exec_mesh_remesh_job(
    rt: &mut crate::KernelRuntime,
    mesh_handle: u64,
    bytes: &[u8],
) -> Result<i32, forgeax_modeling_kernel::error::KernelError> {
    rt.clear_error();
    let parsed = (|| -> Result<(RemeshJobParams, f64), FxemJobError> {
        let mut r = BinReader::new(bytes);
        decode_remesh_params(&mut r)
    })();
    let (params, work_budget) = match parsed {
        Ok(v) => v,
        Err(e) => {
            rt.last_blob = e.to_json().into_bytes();
            return Ok(1);
        }
    };
    let result = {
        let mesh = rt.mesh(mesh_handle)?;
        run_remesh_mesh_job(mesh, &params, work_budget)
    };
    match result {
        Ok(out) => {
            let names_json = fmt_mesh_names_json(&out.output);
            let out_handle = rt.meshes.insert(out.output).0;
            let json = append_json_fields(&out.metadata_json, &format!("\"names\":{names_json}"));
            let prov_bytes = i32_slice_to_le_bytes(&out.face_provenance);
            rt.last_blob = pack_handle_json_and_payload(out_handle, &json, &prov_bytes);
            Ok(0)
        }
        Err(e) => {
            rt.last_blob = e.to_json().into_bytes();
            Ok(1)
        }
    }
}

/// Handle-based `remesh` job (`simplify`, `isotropic`, `tiling`).
/// Input params packet: exact same remesh parameter encoding as `mk_fxem_remesh_job` (without FXEM bytes).
/// Output in `last_blob` on `0`:
/// `[out_handle u64 LE][json_len u32 LE][json (includes "names")][face_provenance i32 LE]`.
#[no_mangle]
pub extern "C" fn mk_mesh_remesh_job(
    mesh_handle: u64,
    params_ptr: u32,
    params_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        exec_mesh_remesh_job(rt, mesh_handle, bytes)
    })
}

fn exec_mesh_voxel_job(
    rt: &mut crate::KernelRuntime,
    mesh_handle: u64,
    bytes: &[u8],
) -> Result<i32, forgeax_modeling_kernel::error::KernelError> {
    rt.clear_error();
    let mut r = BinReader::new(bytes);
    let (params, work_budget) = match decode_voxel_params(&mut r) {
        Ok(v) => v,
        Err(e) => {
            rt.last_blob = e.to_json().into_bytes();
            return Ok(1);
        }
    };
    let result = if params.operation == VoxelFxemOp::Mesh {
        let sdf_bytes = match r.bytes_with_u32_len() {
            Ok(s) => s,
            Err(e) => {
                rt.last_blob = e.to_json().into_bytes();
                return Ok(1);
            }
        };
        let source_mesh = if mesh_handle != 0 {
            Some(rt.mesh(mesh_handle)?)
        } else {
            None
        };
        run_voxel_sdf_to_mesh_job(sdf_bytes, source_mesh, &params, work_budget)
    } else {
        let mesh = rt.mesh(mesh_handle)?;
        run_voxel_mesh_job(mesh, &params, work_budget)
    };
    match result {
        Ok(res) => match res.output {
            VoxelMeshJobOutputKind::Sdf(grid) => {
                let fxsd = grid.encode();
                let json = append_json_fields(&res.metadata_json, "\"outputKind\":\"sdf\"");
                rt.last_blob = pack_json_and_payload(&json, &fxsd);
                Ok(0)
            }
            VoxelMeshJobOutputKind::Mesh {
                mesh,
                face_provenance,
            } => {
                let names_json = fmt_mesh_names_json(&mesh);
                let out_handle = rt.meshes.insert(mesh).0;
                let json = append_json_fields(
                    &res.metadata_json,
                    &format!("\"outputKind\":\"mesh\",\"names\":{names_json}"),
                );
                let prov_bytes = i32_slice_to_le_bytes(&face_provenance);
                rt.last_blob = pack_handle_json_and_payload(out_handle, &json, &prov_bytes);
                Ok(0)
            }
        },
        Err(e) => {
            rt.last_blob = e.to_json().into_bytes();
            Ok(1)
        }
    }
}

/// Handle-based `voxel` job (`sdf`, `mesh`, `union`, `offset`, `fill-holes`).
/// Input params packet: exact same voxel parameter encoding as `mk_fxem_voxel_job` (up through `faces`),
/// followed by `[sdf_bytes_with_u32_len]` when `operation == Mesh` (`mesh_handle` may be `0` or an optional Hermite source mesh).
/// Output in `last_blob` on `0`:
/// - For SDF output (`operation == Sdf`): `[json_len u32 LE][json (with "outputKind":"sdf")][fxsd_bytes]`.
/// - For mesh outputs (`Mesh`, `Union`, `Offset`, `FillHoles`): `[out_handle u64 LE][json_len u32 LE][json (with "outputKind":"mesh","names":{...})][face_provenance i32 LE]`.
#[no_mangle]
pub extern "C" fn mk_mesh_voxel_job(
    mesh_handle: u64,
    params_ptr: u32,
    params_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        exec_mesh_voxel_job(rt, mesh_handle, bytes)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::KernelRuntime;
    use forgeax_modeling_kernel::ops::primitives::{append_box, Attribution};
    use forgeax_modeling_kernel::uv::fxem::{decode_fxem, encode_fxem};

    fn insert_box(
        rt: &mut KernelRuntime,
        size: [f64; 3],
        segs: [u32; 3],
        center: [f64; 3],
        mat: Option<&str>,
    ) -> (u64, Vec<u8>) {
        let mut m = EditMesh::new();
        let faces = append_box(&mut m, size, segs, center, Attribution::default()).unwrap();
        if let Some(name) = mat {
            let idx = m.name_index_material(name);
            for &f in &faces {
                m.f_material[f as usize] = idx;
            }
        }
        let fxem = encode_fxem(&m, &FxemNames::from_mesh(&m));
        let canonical = decode_fxem(&fxem).unwrap();
        let h = rt.meshes.insert(canonical).0;
        (h, fxem)
    }

    #[test]
    fn mesh_boolean_and_cavity_fault_match_fxem() {
        let mut rt = KernelRuntime::new();
        let (ha, fa) = insert_box(&mut rt, [1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0], None);
        let (hb, fb) = insert_box(&mut rt, [1.0, 1.0, 1.0], [1, 1, 1], [0.5, 0.0, 0.0], None);

        // Split (2 outputs) via handle
        let mut params = Vec::new();
        params.push(3u8); // split
        params.extend_from_slice(&1e-6f64.to_le_bytes());
        params.extend_from_slice(&1e8f64.to_le_bytes());
        let rc = exec_mesh_boolean_job(&mut rt, ha, hb, &params).unwrap();
        assert_eq!(rc, 0);
        let blob = rt.last_blob.clone();
        let first_h = u64::from_le_bytes(blob[0..8].try_into().unwrap());
        let json_len = u32::from_le_bytes(blob[8..12].try_into().unwrap()) as usize;
        let json = std::str::from_utf8(&blob[12..12 + json_len]).unwrap();
        assert!(json.contains("\"status\":\"ok\""));
        assert!(json.contains("\"names\":{"));
        assert!(json.contains("\"outputNames\":["));
        let mut off = 12 + json_len;
        let out_count = u32::from_le_bytes(blob[off..off + 4].try_into().unwrap()) as usize;
        off += 4;
        assert_eq!(out_count, 2);
        let h0 = u64::from_le_bytes(blob[off..off + 8].try_into().unwrap());
        let h1 = u64::from_le_bytes(blob[off + 8..off + 16].try_into().unwrap());
        assert_eq!(h0, first_h);
        assert_ne!(h0, 0);
        assert_ne!(h1, 0);

        // Compare output meshes against FXEM boolean job
        let fx = run_boolean_fxem_job(&fa, &fb, BooleanJobOp::Split, 1e-6, 1e8).unwrap();
        let m0 = rt.mesh(h0).unwrap();
        let m1 = rt.mesh(h1).unwrap();
        assert_eq!(encode_fxem(m0, &FxemNames::from_mesh(m0)), fx.outputs[0]);
        assert_eq!(encode_fxem(m1, &FxemNames::from_mesh(m1)), fx.outputs[1]);

        // Cavity fault on clean box
        let mut cf_params = Vec::new();
        cf_params.extend_from_slice(&1e-6f64.to_le_bytes());
        cf_params.extend_from_slice(&1e6f64.to_le_bytes());
        assert_eq!(exec_mesh_cavity_fault(&mut rt, ha, &cf_params).unwrap(), 0);
        let cf_blob = &rt.last_blob;
        let cf_jlen = u32::from_le_bytes(cf_blob[0..4].try_into().unwrap()) as usize;
        assert_eq!(
            std::str::from_utf8(&cf_blob[4..4 + cf_jlen]).unwrap(),
            "{\"fault\":null}"
        );

        // Invalid handle returns KernelError
        assert!(exec_mesh_boolean_job(&mut rt, 999_999, hb, &params).is_err());
    }

    #[test]
    fn mesh_remesh_and_voxel_match_fxem() {
        let mut rt = KernelRuntime::new();
        let (hr, fr) = insert_box(
            &mut rt,
            [2.0, 2.0, 2.0],
            [3, 3, 3],
            [0.0, 0.0, 0.0],
            Some("Steel"),
        );

        // Remesh simplify packet
        let mut rbuf = Vec::new();
        rbuf.push(0u8); // simplify
        rbuf.extend_from_slice(&[1, 1, 1, 1, 0]); // constraints
        rbuf.push(1u8); // volume quadric
        rbuf.extend_from_slice(&1e8f64.to_le_bytes()); // budget
        rbuf.push(0u8); // no faces
        rbuf.push(1u8);
        rbuf.extend_from_slice(&24u32.to_le_bytes()); // target_faces = 24
        rbuf.push(0u8); // no max_error
        rbuf.push(0u8); // no clearance
        rbuf.push(0u8); // no max_aspect
        rbuf.push(0u8); // no max_valence
        rbuf.extend_from_slice(&0u32.to_le_bytes()); // 0 silhouette_eyes
        rbuf.push(0u8); // no silhouette_weight
        rbuf.push(0u8); // no target_edge_length
        rbuf.push(0u8); // no adaptive
        rbuf.push(0u8); // no iterations
        rbuf.push(0u8); // no smoothing
        rbuf.push(0u8); // no direction

        assert_eq!(exec_mesh_remesh_job(&mut rt, hr, &rbuf).unwrap(), 0);
        let blob = rt.last_blob.clone();
        let out_h = u64::from_le_bytes(blob[0..8].try_into().unwrap());
        let jlen = u32::from_le_bytes(blob[8..12].try_into().unwrap()) as usize;
        let json = std::str::from_utf8(&blob[12..12 + jlen]).unwrap();
        assert!(json.contains("\"Steel\""));
        assert!(json.contains("\"names\":{"));

        // Compare against FXEM remesh
        let mut reader = BinReader::new(&rbuf);
        let (rparams, rbudget) = decode_remesh_params(&mut reader).unwrap();
        let fx_remesh = run_remesh_fxem_job(&fr, &rparams, rbudget).unwrap();
        let rm = rt.mesh(out_h).unwrap();
        assert_eq!(encode_fxem(rm, &FxemNames::from_mesh(rm)), fx_remesh.output);

        // Voxel SDF via handle
        let (hv, fv) = insert_box(&mut rt, [1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0], None);
        let build_voxel_prefix = |op: u8, sharp: u8, dist: f64| -> Vec<u8> {
            let mut v = Vec::new();
            v.push(op);
            v.push(0u8); // winding
            v.push(sharp);
            v.extend_from_slice(&0.25f64.to_le_bytes()); // voxel_size
            v.extend_from_slice(&2u32.to_le_bytes()); // band
            v.extend_from_slice(&0.0f64.to_le_bytes()); // radius
            v.extend_from_slice(&dist.to_le_bytes()); // distance
            v.extend_from_slice(&0.0f64.to_le_bytes()); // iso
            v.extend_from_slice(&0u32.to_le_bytes()); // smooth
            v.extend_from_slice(&1e8f64.to_le_bytes()); // work_budget
            v.push(0u8); // no faces
            v
        };
        let sdf_params = build_voxel_prefix(0, 0, 0.0);
        assert_eq!(exec_mesh_voxel_job(&mut rt, hv, &sdf_params).unwrap(), 0);
        let sdf_blob = rt.last_blob.clone();
        let sjlen = u32::from_le_bytes(sdf_blob[0..4].try_into().unwrap()) as usize;
        let sjson = std::str::from_utf8(&sdf_blob[4..4 + sjlen]).unwrap();
        assert!(sjson.contains("\"outputKind\":\"sdf\""));
        let fxsd = &sdf_blob[4 + sjlen..];

        // Voxel Mesh extraction from FXSD + Hermite handle
        let mut mesh_params = build_voxel_prefix(1, 1, 0.0);
        mesh_params.extend_from_slice(&(fxsd.len() as u32).to_le_bytes());
        mesh_params.extend_from_slice(fxsd);
        assert_eq!(exec_mesh_voxel_job(&mut rt, hv, &mesh_params).unwrap(), 0);
        let m_blob = rt.last_blob.clone();
        let vm_h = u64::from_le_bytes(m_blob[0..8].try_into().unwrap());
        let mjlen = u32::from_le_bytes(m_blob[8..12].try_into().unwrap()) as usize;
        let mjson = std::str::from_utf8(&m_blob[12..12 + mjlen]).unwrap();
        assert!(mjson.contains("\"outputKind\":\"mesh\""));
        assert!(mjson.contains("\"names\":{"));

        // Compare against FXEM voxel mesh extraction
        let mut vr = BinReader::new(&mesh_params);
        let (vparams, vbudget) = decode_voxel_params(&mut vr).unwrap();
        let fx_vox = run_voxel_fxem_job(fxsd, Some(&fv), &vparams, vbudget).unwrap();
        let vm = rt.mesh(vm_h).unwrap();
        assert_eq!(encode_fxem(vm, &FxemNames::from_mesh(vm)), fx_vox.output);
    }
}
