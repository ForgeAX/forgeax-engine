//! Zero-copy C-ABI WASM exports for Region2D, UV seam-island/orientation helpers,
//! and FXEM-direct compute jobs (`boolean`, `cavity_fault`, `remesh`, `subdivide`,
//! `skin.bind`, `voxel`).

use std::collections::HashSet;

use crate::kernel_status;
use forgeax_modeling_kernel::dmath;
use forgeax_modeling_kernel::mesh::CornerChannelKind;
use forgeax_modeling_kernel::ops::bevel_full::BevelError;
use forgeax_modeling_kernel::ops::boolean_job::{BooleanJobOp, CavityFaultKind};
use forgeax_modeling_kernel::ops::fxem_jobs::{
    cavity_fault_fxem, run_boolean_fxem_job, run_remesh_fxem_job, run_skin_bind_fxem_job,
    run_subdivide_fxem_job, run_voxel_fxem_job, FxemJobError, SkinBindFxemJobParams,
    SubdivideFxemJobParams, VoxelFxemJobParams, VoxelFxemOp,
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
            let json = match fault {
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
            };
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

/// Direct FXEM-in / FXEM-out `remesh` job (`simplify`, `isotropic`, `tiling`).
/// Output: `[u32 json_len][metadata json][u32 2][len0][len1][fxem_out][face_provenance i32 LE]`.
#[no_mangle]
pub extern "C" fn mk_fxem_remesh_job(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let run = || -> Result<Vec<u8>, FxemJobError> {
            let mut r = BinReader::new(bytes);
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
            let fxem = r.bytes_with_u32_len()?;
            let params = RemeshJobParams {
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
            };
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

/// Direct FXEM/FXSD-in / FXEM/FXSD-out `voxel` job.
/// Output: `[u32 json_len][metadata json][u32 out_count (1 for Sdf, 2 for surface ops)][lens...][output_bytes][optional face_provenance i32 LE]`.
#[no_mangle]
pub extern "C" fn mk_fxem_voxel_job(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let run = || -> Result<Vec<u8>, FxemJobError> {
            let mut r = BinReader::new(bytes);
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
            let input_0 = r.bytes_with_u32_len()?;
            let input_1 = if r.u8()? != 0 {
                Some(r.bytes_with_u32_len()?)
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
            let params = VoxelFxemJobParams {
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
