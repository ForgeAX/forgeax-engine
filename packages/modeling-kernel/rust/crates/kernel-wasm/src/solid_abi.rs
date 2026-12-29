//! Lean handle-resident solid C-ABI (`runtime-core` -> `modeling_kernel_core.wasm`).
//!
//! Reuses `Arena<EditMesh>` (`Handle(u64)`), `KernelErrorCode`, `BuiltMesh`,
//! `boolean_full`, `bevel_full`, `shell_full`, `voxel` (`smooth_min`), `remesh`,
//! `uv/ops`, `solid_dir`, `solid_shapes`, and `solid_queries`.
//! Zero `kernel-protocol`, zero JSON parsing/serialization, zero legacy exports.

use std::cell::UnsafeCell;
use std::collections::{BTreeMap, HashSet};
use std::ops::{Deref, DerefMut};

use crate::ffi::{input_slice, output_slice};
use forgeax_modeling_kernel::arena::{Arena, Handle};
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::geometry::{BuiltMesh, IndexOutput, OutputMode};
use forgeax_modeling_kernel::mesh::geom::{dot, normalize, Vec3};
use forgeax_modeling_kernel::mesh::{CornerChannelKind, EditMesh};
use forgeax_modeling_kernel::ops::assembly::append_mesh;
use forgeax_modeling_kernel::ops::bevel_full::{bevel_full, BevelError, BevelFullOptions};
use forgeax_modeling_kernel::ops::boolean_full::{boolean_op_full, BooleanFullOptions};
use forgeax_modeling_kernel::ops::boolean_job::BooleanJobOp;
use forgeax_modeling_kernel::ops::primitives::{
    append_box, append_cylinder, append_sphere, append_torus, revolve_surface_full,
    set_material_faces, Attribution,
};
use forgeax_modeling_kernel::ops::region::{extrude, inset, RegionMode};
use forgeax_modeling_kernel::ops::remesh::{
    isotropic_remesh, qem_simplify, ConstraintLevel, PreserveConstraints, RemeshOptions,
    SimplifyOptions,
};
use forgeax_modeling_kernel::ops::shapes::{append_cone, append_loft};
use forgeax_modeling_kernel::ops::shell_full::{shell_full, ShellDirection, ShellFullOptions};
use forgeax_modeling_kernel::ops::solid_dir::{resolve_dir_edges, resolve_dir_faces};
use forgeax_modeling_kernel::ops::solid_shapes::{append_capsule, append_extrude2d};
use forgeax_modeling_kernel::ops::sweep::sweep_polyline_ext;
use forgeax_modeling_kernel::ops::voxel::{
    build_voxel_field, surface_nets_full, VoxelFieldOptions, VoxelSign, VoxelSurfaceOptions,
};
use forgeax_modeling_kernel::ops::wave2::{flip_faces, mirror};
use forgeax_modeling_kernel::query::solid_queries::{
    apply_solid_normals, build_solid_render_mesh, clearance_solid, grounded_solid, inspect_solid,
};
use forgeax_modeling_kernel::uv::{
    auto_uv, project_uv, unwrap_uv_lscm, ProjectionMode, SeamSource,
};

pub const FLAG_CONSUME: u32 = 1 << 0;
/// For `mk_solid_transform`: treat `mat4_ptr` as 13 `f64` TRS+pivot values
/// `[tx, ty, tz, qx, qy, qz, qw, sx, sy, sz, px, py, pz]`, applying `T(t) * R(q) * S(s) * T(-p)`.
pub const FLAG_TRS_PIVOT: u32 = 1 << 1;

// Structured error site op IDs (`last_error_site = [op_id, batch_index, sub_code, aux]`).
const OP_GENERIC: i32 = 0;
const OP_SCATTER: i32 = 1;
const OP_CSG: i32 = 2;
const OP_SMOOTH_ADD: i32 = 3;
const OP_MERGE: i32 = 4;

const DEFAULT_WORK_BUDGET: f64 = 200_000_000.0;

struct SolidRuntime {
    meshes: Arena<EditMesh>,
    scratch: Vec<u8>,
    last_error_code: u16,
    last_error_field: Vec<u8>,
    last_error_reason: Vec<u8>,
    last_error_site: [i32; 4],
    next_scope_token: u32,
    scope_stack: Vec<(u32, usize)>,
    scope_allocs: Vec<u64>,
}

impl SolidRuntime {
    fn new() -> Self {
        Self {
            meshes: Arena::new(),
            scratch: vec![0u8; 4096],
            last_error_code: 0,
            last_error_field: Vec::new(),
            last_error_reason: Vec::new(),
            last_error_site: [0; 4],
            next_scope_token: 1,
            scope_stack: Vec::new(),
            scope_allocs: Vec::new(),
        }
    }

    fn clear_error(&mut self) {
        self.last_error_code = 0;
        self.last_error_field.clear();
        self.last_error_reason.clear();
        self.last_error_site = [0; 4];
    }

    #[cold]
    #[inline(never)]
    fn set_error(&mut self, err: KernelError, site: [i32; 4]) {
        self.last_error_code = err.code as u16;
        self.last_error_field.clear();
        self.last_error_field
            .extend_from_slice(err.field.as_bytes());
        self.last_error_reason.clear();
        self.last_error_reason
            .extend_from_slice(err.reason.as_bytes());
        self.last_error_site = site;
    }

    fn insert_solid(&mut self, mesh: EditMesh) -> u64 {
        let h = self.meshes.insert(mesh).0;
        if !self.scope_stack.is_empty() {
            self.scope_allocs.push(h);
        }
        h
    }

    fn mesh(&self, h: u64) -> Result<&EditMesh, KernelError> {
        self.meshes
            .get(Handle(h))
            .ok_or_else(KernelError::invalid_handle)
    }

    fn mesh_mut(&mut self, h: u64) -> Result<&mut EditMesh, KernelError> {
        self.meshes
            .get_mut(Handle(h))
            .ok_or_else(KernelError::invalid_handle)
    }

    fn remove_solid(&mut self, h: u64) -> Result<EditMesh, KernelError> {
        self.meshes
            .remove(Handle(h))
            .ok_or_else(KernelError::invalid_handle)
    }
}

/// Trap-safe runtime cell (identical invariant to legacy `RuntimeCell`: module imports no host
/// callbacks so exports never re-enter, and a trap leaves no stuck borrow flag).
struct RuntimeCell(UnsafeCell<SolidRuntime>);
struct RuntimeMut<'a>(&'a mut SolidRuntime);

impl Deref for RuntimeMut<'_> {
    type Target = SolidRuntime;
    fn deref(&self) -> &SolidRuntime {
        self.0
    }
}

impl DerefMut for RuntimeMut<'_> {
    fn deref_mut(&mut self) -> &mut SolidRuntime {
        self.0
    }
}

impl RuntimeCell {
    fn borrow(&self) -> &SolidRuntime {
        unsafe { &*self.0.get() }
    }
    fn borrow_mut(&self) -> RuntimeMut<'_> {
        RuntimeMut(unsafe { &mut *self.0.get() })
    }
}

thread_local! {
    static RT: RuntimeCell = RuntimeCell(UnsafeCell::new(SolidRuntime::new()));
}

#[inline]
fn solid_produce(op: impl FnOnce(&mut SolidRuntime) -> Result<u64, (KernelError, [i32; 4])>) -> u64 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        match op(&mut rt) {
            Ok(h) => h,
            Err((err, site)) => {
                rt.set_error(err, site);
                0
            }
        }
    })
}

#[inline]
fn solid_status(op: impl FnOnce(&mut SolidRuntime) -> Result<i32, KernelError>) -> i32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        match op(&mut rt) {
            Ok(v) => v,
            Err(err) => {
                let code = err.code as i32;
                rt.set_error(err, [OP_GENERIC, -1, code, 0]);
                -1
            }
        }
    })
}

#[inline]
fn plain_err(err: KernelError) -> (KernelError, [i32; 4]) {
    let code = err.code as i32;
    (err, [OP_GENERIC, -1, code, 0])
}

fn map_domain_code(code: &str) -> KernelErrorCode {
    match code {
        "model-invalid-argument" => KernelErrorCode::InvalidArgument,
        "model-precondition" => KernelErrorCode::Precondition,
        "model-op-no-effect" => KernelErrorCode::OpNoEffect,
        "model-degenerate" => KernelErrorCode::Degenerate,
        "model-work-budget" => KernelErrorCode::WorkBudget,
        "model-selection-empty" => KernelErrorCode::SelectionEmpty,
        _ => KernelErrorCode::Internal,
    }
}

fn bevel_err(err: BevelError) -> KernelError {
    KernelError::new(map_domain_code(err.code), err.code, err.message)
}

fn bool_err(err: forgeax_modeling_kernel::ops::fxem_jobs::FxemJobError) -> KernelError {
    KernelError::new(map_domain_code(err.code), err.code, err.message)
}

fn parse_constraints(bits: u32) -> PreserveConstraints {
    let lvl = |v: u32| match v {
        0 => ConstraintLevel::Free,
        2 => ConstraintLevel::Pin,
        _ => ConstraintLevel::Keep,
    };
    PreserveConstraints {
        boundary: lvl(bits & 3),
        sharp: lvl((bits >> 2) & 3),
        seam: lvl((bits >> 4) & 3),
        material: lvl((bits >> 6) & 3),
        label: lvl((bits >> 8) & 3),
    }
}

fn mat4_det3(m: &[f64; 16]) -> f64 {
    m[0] * (m[5] * m[10] - m[6] * m[9])
        - m[4] * (m[1] * m[10] - m[2] * m[9])
        + m[8] * (m[1] * m[6] - m[2] * m[5])
}

fn apply_mat4_in_place(mesh: &mut EditMesh, m: &[f64; 16]) -> Result<(), KernelError> {
    if m.iter().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(
            "mat4",
            "matrix entries must be finite",
        ));
    }
    for v in 0..mesh.vertex_high_water {
        if !mesh.is_vertex_alive(v) {
            continue;
        }
        let [x, y, z] = mesh.position(v);
        let nx = m[0] * x + m[4] * y + m[8] * z + m[12];
        let ny = m[1] * x + m[5] * y + m[9] * z + m[13];
        let nz = m[2] * x + m[6] * y + m[10] * z + m[14];
        if !nx.is_finite() || !ny.is_finite() || !nz.is_finite() {
            return Err(KernelError::invalid_value(
                "mat4",
                "transform produced non-finite vertex",
            ));
        }
        mesh.set_position(v, nx, ny, nz);
    }
    if mat4_det3(m) < 0.0 {
        let faces = mesh.faces();
        if !faces.is_empty() {
            flip_faces(mesh, &faces)?;
        }
    }
    Ok(())
}

fn trs_pivot_to_mat4(
    tx: f64,
    ty: f64,
    tz: f64,
    qx: f64,
    qy: f64,
    qz: f64,
    qw: f64,
    sx: f64,
    sy: f64,
    sz: f64,
    px: f64,
    py: f64,
    pz: f64,
) -> Result<[f64; 16], KernelError> {
    let vals = [tx, ty, tz, qx, qy, qz, qw, sx, sy, sz, px, py, pz];
    if vals.iter().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(
            "trs",
            "TRS+pivot values must be finite",
        ));
    }
    let norm = (qx * qx + qy * qy + qz * qz + qw * qw).sqrt();
    let (x, y, z, w) = if norm > 1e-12 && norm.is_finite() {
        (qx / norm, qy / norm, qz / norm, qw / norm)
    } else {
        (0.0, 0.0, 0.0, 1.0)
    };
    let xx = x * x;
    let yy = y * y;
    let zz = z * z;
    let xy = x * y;
    let xz = x * z;
    let yz = y * z;
    let wx = w * x;
    let wy = w * y;
    let wz = w * z;
    let r00 = (1.0 - 2.0 * (yy + zz)) * sx;
    let r10 = 2.0 * (xy + wz) * sx;
    let r20 = 2.0 * (xz - wy) * sx;
    let r01 = 2.0 * (xy - wz) * sy;
    let r11 = (1.0 - 2.0 * (xx + zz)) * sy;
    let r21 = 2.0 * (yz + wx) * sy;
    let r02 = 2.0 * (xz + wy) * sz;
    let r12 = 2.0 * (yz - wx) * sz;
    let r22 = (1.0 - 2.0 * (xx + yy)) * sz;
    // T(t) * R(q) * S(s) * T(-p)
    let ox = tx - (r00 * px + r01 * py + r02 * pz);
    let oy = ty - (r10 * px + r11 * py + r12 * pz);
    let oz = tz - (r20 * px + r21 * py + r22 * pz);
    Ok([
        r00, r10, r20, 0.0,
        r01, r11, r21, 0.0,
        r02, r12, r22, 0.0,
        ox, oy, oz, 1.0,
    ])
}

fn read_scatter_mat4(data: &[f32], index: usize, mode: u8) -> Result<[f64; 16], KernelError> {
    match mode {
        0 => {
            let b = index * 3;
            let (tx, ty, tz) = (data[b] as f64, data[b + 1] as f64, data[b + 2] as f64);
            if !tx.is_finite() || !ty.is_finite() || !tz.is_finite() {
                return Err(KernelError::invalid_value("xforms", "non-finite translation"));
            }
            Ok([
                1.0, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                tx, ty, tz, 1.0,
            ])
        }
        1 => {
            let b = index * 10;
            trs_pivot_to_mat4(
                data[b] as f64, data[b + 1] as f64, data[b + 2] as f64,
                data[b + 3] as f64, data[b + 4] as f64, data[b + 5] as f64, data[b + 6] as f64,
                data[b + 7] as f64, data[b + 8] as f64, data[b + 9] as f64,
                0.0, 0.0, 0.0,
            )
        }
        2 => {
            let b = index * 16;
            let mut m = [0.0f64; 16];
            for k in 0..16 {
                m[k] = data[b + k] as f64;
            }
            Ok(m)
        }
        3 => {
            let b = index * 13;
            trs_pivot_to_mat4(
                data[b] as f64, data[b + 1] as f64, data[b + 2] as f64,
                data[b + 3] as f64, data[b + 4] as f64, data[b + 5] as f64, data[b + 6] as f64,
                data[b + 7] as f64, data[b + 8] as f64, data[b + 9] as f64,
                data[b + 10] as f64, data[b + 11] as f64, data[b + 12] as f64,
            )
        }
        _ => Err(KernelError::invalid_value(
            "transformMode",
            "expected 0 (xyz), 1 (trs), 2 (mat4), or 3 (trs+pivot)",
        )),
    }
}

/// Normalize a 2D revolve profile so closed loops touching the revolve axis (`r <= eps`)
/// unwrap cleanly into open meridian profiles with axis endpoints instead of failing.
fn normalize_revolve_profile(raw: &[[f64; 2]]) -> Result<Vec<[f64; 2]>, KernelError> {
    const AXIS_EPS: f64 = 1e-9;
    const DUP_EPS2: f64 = 1e-24;
    if raw.len() < 2 {
        return Err(KernelError::invalid_value(
            "points",
            "at least 2 profile points are required",
        ));
    }
    let mut pts: Vec<[f64; 2]> = Vec::with_capacity(raw.len());
    for &[r, y] in raw {
        if !r.is_finite() || !y.is_finite() {
            return Err(KernelError::invalid_value(
                "points",
                "profile coordinates must be finite",
            ));
        }
        if r < -AXIS_EPS {
            return Err(KernelError::invalid_value(
                "points",
                "profile radii must be >= 0",
            ));
        }
        let snapped = [if r <= AXIS_EPS { 0.0 } else { r }, y];
        if let Some(&prev) = pts.last() {
            let dr = snapped[0] - prev[0];
            let dy = snapped[1] - prev[1];
            if dr * dr + dy * dy <= DUP_EPS2 {
                continue;
            }
        }
        pts.push(snapped);
    }
    if pts.len() < 2 {
        return Err(KernelError::degenerate(
            "points",
            "profile collapsed to fewer than 2 distinct points",
        ));
    }
    let first = pts[0];
    let last = pts[pts.len() - 1];
    let is_closed = pts.len() > 2
        && (first[0] - last[0]).powi(2) + (first[1] - last[1]).powi(2) <= DUP_EPS2;
    if is_closed {
        let open = &pts[..pts.len() - 1];
        let m = open.len();
        if open[0][0] == 0.0 {
            // Closed loop started on axis: strip closing duplicate; ensure last point is also on axis if present.
            if open[m - 1][0] == 0.0 {
                return Ok(open.to_vec());
            }
            if open[1][0] == 0.0 {
                // Edge (open[0], open[1]) lies on axis: rotate so it becomes (last, first).
                let mut rotated = Vec::with_capacity(m);
                for k in 0..m {
                    rotated.push(open[(1 + k) % m]);
                }
                return Ok(rotated);
            }
            // Single axis-touching vertex repeated at end -> drop closing duplicate so it stays open with 1 pole.
            return Ok(open.to_vec());
        }
        // Check if an interior segment lies along the axis (open[i].r == 0 && open[i+1].r == 0).
        if let Some(axis_i) = (0..m).find(|&i| open[i][0] == 0.0 && open[(i + 1) % m][0] == 0.0) {
            let mut rotated = Vec::with_capacity(m);
            for k in 0..m {
                rotated.push(open[(axis_i + 1 + k) % m]);
            }
            return Ok(rotated);
        }
    }
    Ok(pts)
}

fn write_built_meta(built: &BuiltMesh, out_meta_ptr: u32) {
    let (idx_kind, idx_ptr, idx_count) = match &built.indices {
        IndexOutput::None => (0u32, 0u32, 0u32),
        IndexOutput::U16(v) => (1u32, v.as_ptr() as u32, v.len() as u32),
        IndexOutput::U32(v) => (2u32, v.as_ptr() as u32, v.len() as u32),
    };
    let out = unsafe { output_slice::<u32>(out_meta_ptr, 16) };
    out[0] = built.vertex_count;
    out[1] = built.layout.array_stride as u32;
    out[2] = built.layout.mask;
    out[3] = built.interleaved.as_ptr() as u32;
    out[4] = built.interleaved.len() as u32;
    out[5] = idx_kind;
    out[6] = idx_ptr;
    out[7] = idx_count;
    out[8] = built.channels.len() as u32;
    out[9] = built.submeshes.len() as u32;
    for i in 0..6 {
        out[10 + i] = built.aabb[i].to_bits();
    }
}

fn inspect_built(handle: u64, read: impl FnOnce(&BuiltMesh) -> Option<i32>) -> i32 {
    RT.with(|rt| {
        let rt = rt.borrow();
        rt.meshes
            .get(Handle(handle))
            .and_then(|m| m.last_built.as_ref())
            .and_then(read)
            .unwrap_or(-1)
    })
}

// =========================================================================
// 1. Shared Scratch, Structured Error & BuiltMesh Metadata (13 exports)
// =========================================================================

#[no_mangle]
pub extern "C" fn mk_scratch_ensure(min_len: u32) -> u32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        let target = min_len as usize;
        if rt.scratch.len() < target {
            rt.scratch.resize(target.next_power_of_two(), 0);
        }
        rt.scratch.as_mut_ptr() as u32
    })
}

#[no_mangle]
pub extern "C" fn mk_last_error_code() -> u16 {
    RT.with(|rt| rt.borrow().last_error_code)
}

#[no_mangle]
pub extern "C" fn mk_last_error_field_ptr() -> u32 {
    RT.with(|rt| rt.borrow().last_error_field.as_ptr() as u32)
}

#[no_mangle]
pub extern "C" fn mk_last_error_field_len() -> u32 {
    RT.with(|rt| rt.borrow().last_error_field.len() as u32)
}

#[no_mangle]
pub extern "C" fn mk_last_error_reason_ptr() -> u32 {
    RT.with(|rt| rt.borrow().last_error_reason.as_ptr() as u32)
}

#[no_mangle]
pub extern "C" fn mk_last_error_reason_len() -> u32 {
    RT.with(|rt| rt.borrow().last_error_reason.len() as u32)
}

#[no_mangle]
pub extern "C" fn mk_last_error_site_ptr() -> u32 {
    RT.with(|rt| rt.borrow().last_error_site.as_ptr() as u32)
}

#[no_mangle]
pub extern "C" fn mk_mesh_built_meta(handle: u64, out_meta_ptr: u32) -> i32 {
    solid_status(|rt| {
        let built = rt
            .mesh(handle)?
            .last_built
            .as_ref()
            .ok_or_else(|| KernelError::precondition("build", "mesh has not been built yet"))?;
        write_built_meta(built, out_meta_ptr);
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_built_channel_meta(handle: u64, index: u32, out_meta_ptr: u32) -> i32 {
    inspect_built(handle, |built| {
        let item = built.channels.get(index as usize)?;
        unsafe {
            (out_meta_ptr as *mut [u32; 4]).write([
                item.kind as u32,
                item.format as u32,
                item.bytes.as_ptr() as u32,
                item.bytes.len() as u32,
            ]);
        }
        Some(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_built_submesh_meta(handle: u64, index: u32, out_meta_ptr: u32) -> i32 {
    inspect_built(handle, |built| {
        let item = built.submeshes.get(index as usize)?;
        unsafe {
            (out_meta_ptr as *mut [u32; 5]).write([
                item.index_offset,
                item.index_count,
                item.vertex_count,
                item.topology as u32,
                item.material_slot,
            ]);
        }
        Some(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_built_layout_len(handle: u64) -> i32 {
    inspect_built(handle, |built| Some(built.layout.entries.len() as i32))
}

#[no_mangle]
pub extern "C" fn mk_mesh_built_layout_entry(handle: u64, index: u32, out_meta_ptr: u32) -> i32 {
    inspect_built(handle, |built| {
        let item = built.layout.entries.get(index as usize)?;
        unsafe {
            (out_meta_ptr as *mut [u32; 2]).write([item.kind as u32, item.format as u32]);
        }
        Some(0)
    })
}

/// Write `[ptr, len]` UTF-8 slice metadata for compacted material slot `slot` of `last_built`.
#[no_mangle]
pub extern "C" fn mk_mesh_built_slot_name(handle: u64, slot: u32, out_meta_ptr: u32) -> i32 {
    inspect_built(handle, |built| {
        let name = built.material_slots.get(slot as usize)?;
        unsafe {
            (out_meta_ptr as *mut [u32; 2]).write([name.as_ptr() as u32, name.len() as u32]);
        }
        Some(0)
    })
}

// =========================================================================
// 2. Lifecycle & Scope Arena (5 exports)
// =========================================================================

#[no_mangle]
pub extern "C" fn mk_solid_drop(h: u64) -> i32 {
    RT.with(|rt| {
        if rt.borrow_mut().meshes.remove(Handle(h)).is_some() {
            0
        } else {
            -1
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_clone(h: u64) -> u64 {
    solid_produce(|rt| {
        let cloned = rt.mesh(h).map_err(plain_err)?.clone();
        Ok(rt.insert_solid(cloned))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_live_count() -> u32 {
    RT.with(|rt| rt.borrow().meshes.live_count() as u32)
}

#[no_mangle]
pub extern "C" fn mk_solid_scope_push() -> u32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        let token = rt.next_scope_token;
        rt.next_scope_token = rt.next_scope_token.wrapping_add(1).max(1);
        let start = rt.scope_allocs.len();
        rt.scope_stack.push((token, start));
        token
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_scope_pop(token: u32, keep_ptr: u32, keep_count: u32) -> u32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        let Some(&(top_token, start)) = rt.scope_stack.last() else {
            rt.set_error(
                KernelError::precondition("scope", "no active solid scope to pop"),
                [OP_GENERIC, -1, 0, token as i32],
            );
            return u32::MAX;
        };
        if top_token != token {
            rt.set_error(
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "token",
                    "solid scope pop order mismatch",
                ),
                [OP_GENERIC, -1, top_token as i32, token as i32],
            );
            return u32::MAX;
        }
        rt.scope_stack.pop();
        let keep: HashSet<u64> = if keep_ptr == 0 || keep_count == 0 {
            HashSet::new()
        } else {
            unsafe { input_slice::<u64>(keep_ptr, keep_count as usize) }
                .iter()
                .copied()
                .collect()
        };
        let allocated: Vec<u64> = rt.scope_allocs.drain(start..).collect();
        let has_parent = !rt.scope_stack.is_empty();
        let mut dropped = 0u32;
        for h in allocated {
            if keep.contains(&h) {
                if has_parent {
                    rt.scope_allocs.push(h);
                }
            } else if rt.meshes.remove(Handle(h)).is_some() {
                dropped += 1;
            }
        }
        dropped
    })
}

// =========================================================================
// 3. Primitives & Generators (10 exports)
// =========================================================================

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_box(
    sx: f64,
    sy: f64,
    sz: f64,
    seg_x: u32,
    seg_y: u32,
    seg_z: u32,
    cx: f64,
    cy: f64,
    cz: f64,
) -> u64 {
    solid_produce(|rt| {
        let mut mesh = EditMesh::new();
        append_box(
            &mut mesh,
            [sx, sy, sz],
            [seg_x.max(1), seg_y.max(1), seg_z.max(1)],
            [cx, cy, cz],
            Attribution::default(),
        )
        .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_cylinder(
    r_top: f64,
    r_bot: f64,
    height: f64,
    radial_segs: u32,
    height_segs: u32,
    open_ended: u32,
    cx: f64,
    cy: f64,
    cz: f64,
) -> u64 {
    solid_produce(|rt| {
        let mut mesh = EditMesh::new();
        append_cylinder(
            &mut mesh,
            r_top,
            r_bot,
            height,
            radial_segs.max(3),
            height_segs.max(1),
            open_ended != 0,
            [cx, cy, cz],
            Attribution::default(),
        )
        .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_sphere(
    radius: f64,
    seg_w: u32,
    seg_h: u32,
    cx: f64,
    cy: f64,
    cz: f64,
) -> u64 {
    solid_produce(|rt| {
        let mut mesh = EditMesh::new();
        append_sphere(
            &mut mesh,
            radius,
            seg_w.max(3),
            seg_h.max(2),
            [cx, cy, cz],
            Attribution::default(),
        )
        .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_cone(
    radius: f64,
    height: f64,
    radial_segs: u32,
    open_ended: u32,
    cx: f64,
    cy: f64,
    cz: f64,
) -> u64 {
    solid_produce(|rt| {
        let mut mesh = EditMesh::new();
        append_cone(
            &mut mesh,
            radius,
            height,
            radial_segs.max(3),
            open_ended != 0,
            [cx, cy, cz],
            Attribution::default(),
        )
        .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_torus(
    major_r: f64,
    minor_r: f64,
    radial_segs: u32,
    tubular_segs: u32,
    cx: f64,
    cy: f64,
    cz: f64,
) -> u64 {
    solid_produce(|rt| {
        let mut mesh = EditMesh::new();
        append_torus(
            &mut mesh,
            major_r,
            minor_r,
            radial_segs.max(3),
            tubular_segs.max(3),
            360.0,
            [cx, cy, cz],
            Attribution::default(),
        )
        .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_capsule(
    radius: f64,
    cyl_length: f64,
    cap_segs: u32,
    radial_segs: u32,
    cx: f64,
    cy: f64,
    cz: f64,
) -> u64 {
    solid_produce(|rt| {
        let mut mesh = EditMesh::new();
        append_capsule(
            &mut mesh,
            radius,
            cyl_length,
            cap_segs,
            radial_segs,
            [cx, cy, cz],
            Attribution::default(),
        )
        .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_extrude2d(
    pts_ptr: u32,
    pt_count: u32,
    loops_ptr: u32,
    loop_count: u32,
    depth: f64,
    steps: u32,
) -> u64 {
    solid_produce(|rt| {
        if pts_ptr == 0 || pt_count < 3 {
            return Err(plain_err(KernelError::invalid_value(
                "points",
                "at least 3 2D points are required",
            )));
        }
        if loops_ptr == 0 || loop_count == 0 {
            return Err(plain_err(KernelError::invalid_value(
                "loops",
                "at least one loop length is required",
            )));
        }
        let raw_pts = unsafe { input_slice::<f64>(pts_ptr, (pt_count as usize) * 2) };
        let raw_loops = unsafe { input_slice::<u32>(loops_ptr, loop_count as usize) };
        let pts: Vec<[f64; 2]> = raw_pts.chunks_exact(2).map(|c| [c[0], c[1]]).collect();
        let loops: Vec<usize> = raw_loops.iter().map(|&n| n as usize).collect();
        let mut mesh = EditMesh::new();
        append_extrude2d(
            &mut mesh,
            &pts,
            &loops,
            depth,
            steps.max(1) as usize,
            Attribution::default(),
        )
        .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_revolve2d(
    pts_ptr: u32,
    pt_count: u32,
    angle_deg: f64,
    segs: u32,
    axis: u8,
) -> u64 {
    solid_produce(|rt| {
        if pts_ptr == 0 || pt_count < 2 {
            return Err(plain_err(KernelError::invalid_value(
                "points",
                "at least 2 profile points are required",
            )));
        }
        if axis > 2 {
            return Err(plain_err(KernelError::invalid_value(
                "axis",
                "expected 0 (X), 1 (Y), or 2 (Z)",
            )));
        }
        let raw_pts = unsafe { input_slice::<f64>(pts_ptr, (pt_count as usize) * 2) };
        let raw_vec: Vec<[f64; 2]> = raw_pts.chunks_exact(2).map(|c| [c[0], c[1]]).collect();
        let pts = normalize_revolve_profile(&raw_vec).map_err(plain_err)?;
        let mut mesh = EditMesh::new();
        revolve_surface_full(
            &mut mesh,
            &pts,
            segs.max(3),
            angle_deg,
            0.0,
            true,
            "side",
            "bottom",
            "top",
            Attribution::default(),
            |x, y, z| match axis {
                0 => [y, -x, z], // proper rotation +Y -> +X (det = +1)
                2 => [x, -z, y], // proper rotation +Y -> +Z (det = +1)
                _ => [x, y, z],
            },
        )
        .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_sweep(
    path_ptr: u32,
    path_count: u32,
    profile_ptr: u32,
    profile_count: u32,
    flags: u32,
    sharp_angle_deg: f64,
    scale_start: f64,
    scale_end: f64,
    twist_deg: f64,
) -> u64 {
    solid_produce(|rt| {
        if path_ptr == 0 || path_count < 2 || profile_ptr == 0 || profile_count < 3 {
            return Err(plain_err(KernelError::invalid_value(
                "sweep",
                "requires >= 2 path points and >= 3 profile points",
            )));
        }
        let raw_path = unsafe { input_slice::<f64>(path_ptr, (path_count as usize) * 3) };
        let raw_prof = unsafe { input_slice::<f64>(profile_ptr, (profile_count as usize) * 2) };
        let path: Vec<Vec3> = raw_path
            .chunks_exact(3)
            .map(|c| [c[0], c[1], c[2]])
            .collect();
        let profile: Vec<[f64; 2]> = raw_prof.chunks_exact(2).map(|c| [c[0], c[1]]).collect();
        let closed = (flags & 1) != 0;
        let caps = (flags & 2) != 0;
        let dir0 = normalize([
            path[1][0] - path[0][0],
            path[1][1] - path[0][1],
            path[1][2] - path[0][2],
        ]);
        let up = if dot(dir0, [0.0, 1.0, 0.0]).abs() > 0.99 {
            [0.0, 0.0, 1.0]
        } else {
            [0.0, 1.0, 0.0]
        };
        let mut mesh = EditMesh::new();
        sweep_polyline_ext(
            &mut mesh,
            &profile,
            &path,
            closed,
            caps && !closed,
            sharp_angle_deg,
            up,
            scale_start,
            scale_end,
            twist_deg,
            Attribution::default(),
        )
        .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_loft(
    pts_ptr: u32,
    pt_count: u32,
    ring_lens_ptr: u32,
    ring_count: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if pts_ptr == 0 || pt_count < 6 || ring_lens_ptr == 0 || ring_count < 2 {
            return Err(plain_err(KernelError::invalid_value(
                "loft",
                "requires >= 2 rings and >= 6 total vertices",
            )));
        }
        let raw_pts = unsafe { input_slice::<f64>(pts_ptr, (pt_count as usize) * 3) };
        let ring_lens = unsafe { input_slice::<u32>(ring_lens_ptr, ring_count as usize) };
        let sum: usize = ring_lens.iter().map(|&n| n as usize).sum();
        if sum != pt_count as usize {
            return Err(plain_err(KernelError::invalid_value(
                "ringLens",
                "sum of ring lengths must equal ptCount",
            )));
        }
        let mut sections: Vec<Vec<Vec3>> = Vec::with_capacity(ring_lens.len());
        let mut off = 0usize;
        for &len in ring_lens {
            let l = len as usize;
            if l < 3 {
                return Err(plain_err(KernelError::invalid_value(
                    "ringLens",
                    "every loft ring must have >= 3 points",
                )));
            }
            let ring = raw_pts[off * 3..(off + l) * 3]
                .chunks_exact(3)
                .map(|c| [c[0], c[1], c[2]])
                .collect();
            sections.push(ring);
            off += l;
        }
        let capped = (flags & 1) != 0;
        let closed = (flags & 2) != 0;
        if closed {
            sections.push(sections[0].clone());
        }
        let mut mesh = EditMesh::new();
        append_loft(&mut mesh, &sections, capped && !closed, Attribution::default())
            .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

// =========================================================================
// 4. Batch Placement & CSG (3 exports)
// =========================================================================

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_scatter(
    target_h: u64,
    src_h: u64,
    xforms_ptr: u32,
    count: u32,
    transform_mode: u8,
    scatter_op: u8,
    flags: u32,
    tolerance: f64,
) -> u64 {
    solid_produce(|rt| {
        if count == 0 || xforms_ptr == 0 {
            return Err(plain_err(KernelError::invalid_value(
                "xforms",
                "scatter requires count >= 1",
            )));
        }
        if scatter_op > 3 {
            return Err(plain_err(KernelError::invalid_value(
                "scatterOp",
                "expected 0 (merge), 1 (add), 2 (cut), or 3 (intersect)",
            )));
        }
        let stride = match transform_mode {
            0 => 3usize,
            1 => 10usize,
            2 => 16usize,
            3 => 13usize,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "transformMode",
                    "expected 0 (xyz), 1 (trs), 2 (mat4), or 3 (trs+pivot)",
                )));
            }
        };
        let xforms = unsafe { input_slice::<f32>(xforms_ptr, (count as usize) * stride) }.to_vec();
        let src_template = rt.mesh(src_h).map_err(plain_err)?.clone();
        let mut acc = if target_h == 0 && scatter_op == 0 {
            EditMesh::new()
        } else {
            rt.mesh(target_h).map_err(plain_err)?.clone()
        };

        let bool_opts = BooleanFullOptions {
            tolerance,
            ..BooleanFullOptions::default()
        };
        for i in 0..(count as usize) {
            let m = read_scatter_mat4(&xforms, i, transform_mode)
                .map_err(|e| {
                    let code = e.code as i32;
                    (e, [OP_SCATTER, i as i32, code, count as i32])
                })?;
            let mut inst = src_template.clone();
            apply_mat4_in_place(&mut inst, &m).map_err(|e| {
                let code = e.code as i32;
                (e, [OP_SCATTER, i as i32, code, count as i32])
            })?;
            match scatter_op {
                0 => {
                    append_mesh(&mut acc, &inst, [0.0; 3], Attribution::default()).map_err(|e| {
                        let code = e.code as i32;
                        (e, [OP_SCATTER, i as i32, code, count as i32])
                    })?;
                }
                1 => {
                    boolean_op_full(&mut acc, Some(&inst), BooleanJobOp::Union, &bool_opts)
                        .map_err(|e| {
                            let ke = bool_err(e);
                            let code = ke.code as i32;
                            (ke, [OP_SCATTER, i as i32, code, count as i32])
                        })?;
                }
                2 => {
                    boolean_op_full(&mut acc, Some(&inst), BooleanJobOp::Difference, &bool_opts)
                        .map_err(|e| {
                            let ke = bool_err(e);
                            let code = ke.code as i32;
                            (ke, [OP_SCATTER, i as i32, code, count as i32])
                        })?;
                }
                3 => {
                    boolean_op_full(&mut acc, Some(&inst), BooleanJobOp::Intersection, &bool_opts)
                        .map_err(|e| {
                            let ke = bool_err(e);
                            let code = ke.code as i32;
                            (ke, [OP_SCATTER, i as i32, code, count as i32])
                        })?;
                }
                _ => unreachable!(),
            }
        }
        if (flags & FLAG_CONSUME) != 0 && target_h != 0 {
            let _ = rt.meshes.remove(Handle(target_h));
        }
        Ok(rt.insert_solid(acc))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_csg(
    target_h: u64,
    csg_op: u8,
    tools_ptr: u32,
    tool_count: u32,
    flags: u32,
    tolerance: f64,
) -> u64 {
    solid_produce(|rt| {
        let op = match csg_op {
            0 => BooleanJobOp::Union,
            1 => BooleanJobOp::Difference,
            2 => BooleanJobOp::Intersection,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "csgOp",
                    "expected 0 (add), 1 (cut), or 2 (intersect)",
                )));
            }
        };
        if tools_ptr == 0 || tool_count == 0 {
            return Err(plain_err(KernelError::invalid_value(
                "tools",
                "at least one tool handle is required",
            )));
        }
        let tool_handles = unsafe { input_slice::<u64>(tools_ptr, tool_count as usize) }.to_vec();
        let mut work = rt.mesh(target_h).map_err(plain_err)?.clone();
        let opts = BooleanFullOptions {
            tolerance,
            ..BooleanFullOptions::default()
        };
        for (i, &th) in tool_handles.iter().enumerate() {
            let tool = rt.mesh(th).map_err(|e| {
                let code = e.code as i32;
                (e, [OP_CSG, i as i32, code, tool_count as i32])
            })?;
            boolean_op_full(&mut work, Some(tool), op, &opts).map_err(|e| {
                let ke = bool_err(e);
                let code = ke.code as i32;
                (ke, [OP_CSG, i as i32, code, tool_count as i32])
            })?;
        }
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(target_h));
        }
        Ok(rt.insert_solid(work))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_smooth_add(
    handles_ptr: u32,
    count: u32,
    voxel_size: f64,
    radius: f64,
    band: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if handles_ptr == 0 || count == 0 {
            return Err(plain_err(KernelError::invalid_value(
                "handles",
                "at least one solid handle is required",
            )));
        }
        if !radius.is_finite() || radius < 0.0 {
            return Err(plain_err(KernelError::invalid_value(
                "radius",
                "smooth radius must be finite and >= 0",
            )));
        }
        let handles = unsafe { input_slice::<u64>(handles_ptr, count as usize) }.to_vec();
        let mut combined = EditMesh::new();
        for (i, &h) in handles.iter().enumerate() {
            let src = rt.mesh(h).map_err(|e| {
                let code = e.code as i32;
                (e, [OP_SMOOTH_ADD, i as i32, code, count as i32])
            })?;
            append_mesh(&mut combined, src, [0.0; 3], Attribution::default()).map_err(|e| {
                let code = e.code as i32;
                (e, [OP_SMOOTH_ADD, i as i32, code, count as i32])
            })?;
        }
        let all_faces = combined.faces();
        let field = build_voxel_field(
            &combined,
            &all_faces,
            &VoxelFieldOptions {
                voxel_size,
                band: band.max(1),
                sign: VoxelSign::Winding,
                is_union: true,
                radius,
                margin: 0.0,
                work_budget: DEFAULT_WORK_BUDGET,
            },
        )
        .map_err(plain_err)?;
        let surf = surface_nets_full(
            &field.grid,
            None,
            &VoxelSurfaceOptions {
                iso: 0.0,
                smooth: 0,
                sharp: false,
                work_budget: DEFAULT_WORK_BUDGET,
            },
            Attribution::default(),
        )
        .map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            for h in handles {
                let _ = rt.meshes.remove(Handle(h));
            }
        }
        Ok(rt.insert_solid(surf.mesh))
    })
}

// =========================================================================
// 5. Semantic-Direction Edits (4 exports)
// =========================================================================

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_bevel(
    h: u64,
    dir_mask: u16,
    angle_deg: f64,
    dihedral_deg: f64,
    width: f64,
    segments: u32,
    flags: u32,
    tolerance: f64,
) -> u64 {
    solid_produce(|rt| {
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let edges = resolve_dir_edges(&work, dir_mask, angle_deg, dihedral_deg).map_err(plain_err)?;
        let opts = BevelFullOptions {
            width,
            segments: segments.max(1) as usize,
            material: None,
            tolerance,
            per_edge: BTreeMap::new(),
        };
        bevel_full(&mut work, &edges, &opts, Attribution::default())
            .map_err(|e| plain_err(bevel_err(e)))?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(h));
        }
        Ok(rt.insert_solid(work))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_inset(
    h: u64,
    dir_mask: u16,
    angle_deg: f64,
    thickness: f64,
    depth: f64,
    region_mode: u8,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let mode = RegionMode::from_u8(region_mode).ok_or_else(|| {
            plain_err(KernelError::invalid_value(
                "regionMode",
                "expected 0 (merged), 1 (perFace), or 2 (perIsland)",
            ))
        })?;
        if !depth.is_finite() {
            return Err(plain_err(KernelError::invalid_value(
                "depth",
                "must be finite",
            )));
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = resolve_dir_faces(&work, dir_mask, angle_deg).map_err(plain_err)?;
        let inset_label = if depth != 0.0 {
            work.name_index_label("__solid_inset")
        } else {
            0
        };
        inset(&mut work, &faces, thickness, mode, inset_label).map_err(plain_err)?;
        if depth != 0.0 {
            let inner_role = work.name_index_role("inner");
            let inner: Vec<i32> = work
                .faces()
                .into_iter()
                .filter(|&f| {
                    work.f_label[f as usize] == inset_label
                        && work.f_role[f as usize] == inner_role
                })
                .collect();
            if !inner.is_empty() {
                extrude(&mut work, &inner, depth, mode, inset_label).map_err(plain_err)?;
            }
        }
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(h));
        }
        Ok(rt.insert_solid(work))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_extrude(
    h: u64,
    dir_mask: u16,
    angle_deg: f64,
    distance: f64,
    region_mode: u8,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let mode = RegionMode::from_u8(region_mode).ok_or_else(|| {
            plain_err(KernelError::invalid_value(
                "regionMode",
                "expected 0 (merged), 1 (perFace), or 2 (perIsland)",
            ))
        })?;
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = resolve_dir_faces(&work, dir_mask, angle_deg).map_err(plain_err)?;
        extrude(&mut work, &faces, distance, mode, 0).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(h));
        }
        Ok(rt.insert_solid(work))
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_shell(
    h: u64,
    open_dir_mask: u16,
    angle_deg: f64,
    thickness: f64,
    shell_dir: u8,
    clamp: u32,
    flags: u32,
    tolerance: f64,
) -> u64 {
    solid_produce(|rt| {
        let direction = match shell_dir {
            0 => ShellDirection::In,
            1 => ShellDirection::Out,
            2 => ShellDirection::Both,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "shellDir",
                    "expected 0 (in), 1 (out), or 2 (both)",
                )));
            }
        };
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let all_faces = work.faces();
        let open_faces = if open_dir_mask == 0 {
            Vec::new()
        } else {
            resolve_dir_faces(&work, open_dir_mask, angle_deg).map_err(plain_err)?
        };
        let opts = ShellFullOptions {
            thickness,
            direction,
            clamp: clamp != 0,
            taper: None,
            folds: Vec::new(),
            label: 0,
            tolerance,
        };
        shell_full(&mut work, &all_faces, &open_faces, &opts)
            .map_err(|e| plain_err(bevel_err(e)))?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(h));
        }
        Ok(rt.insert_solid(work))
    })
}

// =========================================================================
// 6. Topology, UV, Normals, Merge, Transform, Mirror, Material (8 exports)
// =========================================================================

#[no_mangle]
pub extern "C" fn mk_solid_remesh(
    h: u64,
    target_edge: f64,
    iterations: u32,
    constraint_bits: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = work.faces();
        let opts = RemeshOptions {
            target_edge_length: target_edge,
            iterations: iterations.max(1) as usize,
            smooth_weight: 0.5,
            constraints: parse_constraints(constraint_bits),
        };
        isotropic_remesh(&mut work, &faces, &opts).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(h));
        }
        Ok(rt.insert_solid(work))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_simplify(
    h: u64,
    target_tris: u32,
    max_error: f64,
    constraint_bits: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = work.faces();
        let opts = SimplifyOptions {
            target_faces: if target_tris > 0 {
                Some(target_tris as usize)
            } else {
                None
            },
            max_error: if max_error.is_finite() && max_error > 0.0 {
                Some(max_error)
            } else {
                None
            },
            volume_preserving: true,
            max_aspect: None,
            max_valence: None,
            constraints: parse_constraints(constraint_bits),
            silhouette_weight: 0.0,
        };
        qem_simplify(&mut work, &faces, &opts, &[]).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(h));
        }
        Ok(rt.insert_solid(work))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_unwrap_uvs(
    h: u64,
    uv_mode: u8,
    seam_angle_deg: f64,
    resolution: u32,
    padding_px: f32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = work.faces();
        match uv_mode {
            0 => {
                auto_uv(
                    &mut work,
                    &faces,
                    seam_angle_deg,
                    true,
                    resolution.max(16),
                    padding_px.max(0.0) as f64,
                    true,
                    CornerChannelKind::Uv0,
                )
                .map_err(plain_err)?;
            }
            1 => {
                // Default closed solids to auto sharp-angle seams instead of failing on LSCM boundary check.
                let seam_angle = if seam_angle_deg.is_finite() && seam_angle_deg > 0.0 {
                    seam_angle_deg
                } else {
                    45.0
                };
                let has_boundary = work.edges().iter().any(|&e| work.is_boundary_edge(e));
                let has_seam_or_sharp = work.edges().iter().any(|&e| {
                    (work.e_flags[e as usize]
                        & (forgeax_modeling_kernel::mesh::EDGE_SEAM
                            | forgeax_modeling_kernel::mesh::EDGE_SHARP))
                        != 0
                });
                if !has_boundary && !has_seam_or_sharp {
                    apply_solid_normals(&mut work, 2, seam_angle).map_err(plain_err)?;
                }
                let still_no_cuts = !work.edges().iter().any(|&e| {
                    work.is_boundary_edge(e)
                        || (work.e_flags[e as usize]
                            & (forgeax_modeling_kernel::mesh::EDGE_SEAM
                                | forgeax_modeling_kernel::mesh::EDGE_SHARP))
                            != 0
                });
                if still_no_cuts {
                    auto_uv(
                        &mut work,
                        &faces,
                        seam_angle.clamp(15.0, 60.0),
                        true,
                        resolution.max(16),
                        padding_px.max(0.0) as f64,
                        true,
                        CornerChannelKind::Uv0,
                    )
                    .map_err(plain_err)?;
                } else if unwrap_uv_lscm(
                    &mut work,
                    &faces,
                    SeamSource::Sharp,
                    CornerChannelKind::Uv0,
                )
                .is_err()
                {
                    auto_uv(
                        &mut work,
                        &faces,
                        seam_angle.clamp(15.0, 60.0),
                        true,
                        resolution.max(16),
                        padding_px.max(0.0) as f64,
                        true,
                        CornerChannelKind::Uv0,
                    )
                    .map_err(plain_err)?;
                }
            }
            2 => {
                project_uv(
                    &mut work,
                    &faces,
                    ProjectionMode::Box,
                    0,
                    1.0,
                    CornerChannelKind::Uv0,
                )
                .map_err(plain_err)?;
            }
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "uvMode",
                    "expected 0 (auto), 1 (lscm), or 2 (box)",
                )));
            }
        }
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(h));
        }
        Ok(rt.insert_solid(work))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_compute_normals(
    h: u64,
    normal_mode: u8,
    sharp_angle_deg: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if (flags & FLAG_CONSUME) != 0 {
            let mut mesh = rt.remove_solid(h).map_err(plain_err)?;
            if let Err(err) = apply_solid_normals(&mut mesh, normal_mode, sharp_angle_deg) {
                let _ = rt.meshes.insert(mesh);
                return Err(plain_err(err));
            }
            Ok(rt.insert_solid(mesh))
        } else {
            let mut mesh = rt.mesh(h).map_err(plain_err)?.clone();
            apply_solid_normals(&mut mesh, normal_mode, sharp_angle_deg).map_err(plain_err)?;
            Ok(rt.insert_solid(mesh))
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_merge(handles_ptr: u32, count: u32, flags: u32) -> u64 {
    solid_produce(|rt| {
        if handles_ptr == 0 || count == 0 {
            return Err(plain_err(KernelError::invalid_value(
                "handles",
                "at least one handle is required",
            )));
        }
        let handles = unsafe { input_slice::<u64>(handles_ptr, count as usize) }.to_vec();
        let mut combined = EditMesh::new();
        for (i, &h) in handles.iter().enumerate() {
            let src = rt.mesh(h).map_err(|e| {
                let code = e.code as i32;
                (e, [OP_MERGE, i as i32, code, count as i32])
            })?;
            append_mesh(&mut combined, src, [0.0; 3], Attribution::default()).map_err(|e| {
                let code = e.code as i32;
                (e, [OP_MERGE, i as i32, code, count as i32])
            })?;
        }
        if (flags & FLAG_CONSUME) != 0 {
            for h in handles {
                let _ = rt.meshes.remove(Handle(h));
            }
        }
        Ok(rt.insert_solid(combined))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_transform(h: u64, mat4_ptr: u32, flags: u32) -> u64 {
    solid_produce(|rt| {
        if mat4_ptr == 0 {
            return Err(plain_err(KernelError::invalid_value(
                "mat4",
                "matrix pointer must be non-null",
            )));
        }
        let m = if (flags & FLAG_TRS_PIVOT) != 0 {
            let s = unsafe { input_slice::<f64>(mat4_ptr, 13) };
            trs_pivot_to_mat4(
                s[0], s[1], s[2],
                s[3], s[4], s[5], s[6],
                s[7], s[8], s[9],
                s[10], s[11], s[12],
            )
            .map_err(plain_err)?
        } else {
            let slice = unsafe { input_slice::<f64>(mat4_ptr, 16) };
            let mut mat = [0.0f64; 16];
            mat.copy_from_slice(slice);
            mat
        };
        let mut mesh = rt.mesh(h).map_err(plain_err)?.clone();
        apply_mat4_in_place(&mut mesh, &m).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(h));
        }
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_mirror(h: u64, axis: u8, weld_dist: f64, flags: u32) -> u64 {
    solid_produce(|rt| {
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        mirror(&mut work, axis, weld_dist).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(h));
        }
        Ok(rt.insert_solid(work))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_assign_material(
    h: u64,
    dir_mask: u16,
    angle_deg: f64,
    slot_name_ptr: u32,
    slot_name_len: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let name_bytes = unsafe { input_slice::<u8>(slot_name_ptr, slot_name_len as usize) };
        let slot_name = std::str::from_utf8(name_bytes)
            .map_err(|_| plain_err(KernelError::invalid_value("slotName", "invalid UTF-8")))?
            .to_string();
        if slot_name.is_empty() {
            return Err(plain_err(KernelError::invalid_value(
                "slotName",
                "material slot name must be non-empty",
            )));
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = resolve_dir_faces(&work, dir_mask, angle_deg).map_err(plain_err)?;
        set_material_faces(&mut work, &faces, &slot_name).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.meshes.remove(Handle(h));
        }
        Ok(rt.insert_solid(work))
    })
}

// =========================================================================
// 7. Spatial Self-Checks (4 exports)
// =========================================================================

#[no_mangle]
pub extern "C" fn mk_solid_inspect(h: u64, out_f64_ptr: u32, out_u32_ptr: u32) -> i32 {
    solid_status(|rt| {
        if out_f64_ptr == 0 || out_u32_ptr == 0 {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "out",
                "output pointers must be non-null",
            ));
        }
        let rep = inspect_solid(rt.mesh(h)?)?;
        let f64s = unsafe { output_slice::<f64>(out_f64_ptr, 10) };
        f64s[0..3].copy_from_slice(&rep.min);
        f64s[3..6].copy_from_slice(&rep.max);
        f64s[6] = rep.volume;
        f64s[7..10].copy_from_slice(&rep.centroid);
        let u32s = unsafe { output_slice::<u32>(out_u32_ptr, 8) };
        u32s[0] = rep.vert_count;
        u32s[1] = rep.edge_count;
        u32s[2] = rep.tri_count;
        u32s[3] = rep.face_count;
        u32s[4] = u32::from(rep.watertight);
        u32s[5] = u32::from(rep.manifold);
        u32s[6] = rep.degenerate_count;
        u32s[7] = rep.euler_char as u32;
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_grounded(h: u64, target_y: f64, tol: f64, out_f64_ptr: u32) -> i32 {
    solid_status(|rt| {
        let (ok, min_y, gap) = grounded_solid(rt.mesh(h)?, target_y, tol)?;
        if out_f64_ptr != 0 {
            let f64s = unsafe { output_slice::<f64>(out_f64_ptr, 2) };
            f64s[0] = min_y;
            f64s[1] = gap;
        }
        Ok(i32::from(ok))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_clearance(a_h: u64, b_h: u64, out_f64_ptr: u32) -> i32 {
    solid_status(|rt| {
        let (status, dist, pt_a, pt_b) = clearance_solid(rt.mesh(a_h)?, rt.mesh(b_h)?)?;
        if out_f64_ptr != 0 {
            let f64s = unsafe { output_slice::<f64>(out_f64_ptr, 7) };
            f64s[0] = dist;
            f64s[1..4].copy_from_slice(&pt_a);
            f64s[4..7].copy_from_slice(&pt_b);
        }
        Ok(status)
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_almost_touch(
    a_h: u64,
    b_h: u64,
    gap_min: f64,
    gap_max: f64,
    out_f64_ptr: u32,
) -> i32 {
    solid_status(|rt| {
        if !gap_min.is_finite() || !gap_max.is_finite() || gap_min < 0.0 || gap_max < gap_min {
            return Err(KernelError::invalid_value(
                "gap",
                "requires 0 <= gapMin <= gapMax",
            ));
        }
        let (status, dist, _, _) = clearance_solid(rt.mesh(a_h)?, rt.mesh(b_h)?)?;
        if out_f64_ptr != 0 {
            let f64s = unsafe { output_slice::<f64>(out_f64_ptr, 1) };
            f64s[0] = dist;
        }
        let hit = status == 1 && dist >= gap_min && dist <= gap_max;
        Ok(i32::from(hit))
    })
}

// =========================================================================
// 8. Zero-Copy Render Export via Existing BuiltMesh Views (1 export)
// =========================================================================

#[no_mangle]
pub extern "C" fn mk_solid_export_render(
    h: u64,
    output_mode: u8,
    normal_mode: u8,
    sharp_angle_deg: f64,
) -> i32 {
    solid_status(|rt| {
        let mode = OutputMode::from_u8(output_mode)
            .ok_or_else(|| KernelError::invalid_value("outputMode", "invalid output mode"))?;
        let mesh = rt.mesh_mut(h)?;
        build_solid_render_mesh(mesh, mode, normal_mode, sharp_angle_deg)?;
        Ok(0)
    })
}
