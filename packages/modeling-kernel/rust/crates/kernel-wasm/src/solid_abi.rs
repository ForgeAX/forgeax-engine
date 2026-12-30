//! Handle-resident solid C-ABI (`mk_solid_*`) over the unified `KernelRuntime`.
//!
//! Shares ONE `scratch` buffer, ONE error/detail/hint/op-report state, ONE `BuiltMesh`
//! metadata/slot/diag surface, and ONE `Arena<EditMesh>` (`protocol.meshes`) with `legacy.rs`.
//! Per-handle ownership in `solid_owner` prevents consuming or dropping legacy/protocol handles
//! or handles owned by a different scope.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use super::{parse_constraints, KernelRuntime, ScopeRecord, RT};
use crate::ffi::{input_slice, output_slice};
use forgeax_modeling_kernel::error::{json_escape, KernelError, KernelErrorCode};
use forgeax_modeling_kernel::geometry::OutputMode;
use forgeax_modeling_kernel::mesh::geom::{dot, normalize, Vec3};
use forgeax_modeling_kernel::mesh::{CornerChannelKind, EditMesh};
use forgeax_modeling_kernel::ops::assembly::append_mesh;
use forgeax_modeling_kernel::ops::bevel_full::{
    bevel_full, BevelError, BevelFullOptions, BevelFullReport,
};
use forgeax_modeling_kernel::ops::boolean_full::{boolean_op_full, BooleanFullOptions};
use forgeax_modeling_kernel::ops::boolean_job::BooleanJobOp;
use forgeax_modeling_kernel::ops::primitives::{
    append_box, append_cylinder, append_sphere, append_torus, revolve_surface_full,
    set_material_faces, Attribution,
};
use forgeax_modeling_kernel::ops::region::{extrude_faces, inset_faces, RegionMode};
use forgeax_modeling_kernel::ops::remesh::{ConstraintLevel, PreserveConstraints};
use forgeax_modeling_kernel::ops::remesh_job::{
    run_remesh_job_with_cancel, BlockedCollapseBreakdown, RemeshConstraintLevel,
    RemeshJobConstraints, RemeshJobMetrics, RemeshJobOp, RemeshJobParams, RemeshQuadricKind,
};
use forgeax_modeling_kernel::ops::shapes::{append_cone, append_loft_ext};
use forgeax_modeling_kernel::ops::shell_full::{
    shell_full, ShellDirection, ShellFullOptions, ShellFullReport,
};
use forgeax_modeling_kernel::ops::solid_dir::{resolve_dir_edges, resolve_dir_faces};
use forgeax_modeling_kernel::ops::solid_shapes::{append_capsule, append_extrude2d};
use forgeax_modeling_kernel::ops::sweep::sweep_polyline_ext;
use forgeax_modeling_kernel::ops::voxel::{
    build_voxel_field, surface_nets_full, VoxelFieldOptions, VoxelSign, VoxelSurfaceOptions,
};
use forgeax_modeling_kernel::ops::wave2::{flip_faces, mirror};
use forgeax_modeling_kernel::query::export_mesh::{
    export_mesh_to_built, used_material_names, ExportMeshOptions, MissingUvPolicy, NormalMode,
    NormalShading, NormalSplit,
};
use forgeax_modeling_kernel::query::solid_queries::{
    apply_solid_normals, clearance_solid, grounded_solid, inspect_solid, SpatialRelation,
};
use forgeax_modeling_kernel::uv::{
    auto_uv, project_uv, unwrap_uv_lscm, ProjectionMode, SeamSource,
};

#[path = "solid_abi_curves.rs"]
mod solid_abi_curves;
#[path = "solid_abi_deform.rs"]
mod solid_abi_deform;
#[path = "solid_abi_panel.rs"]
mod solid_abi_panel;
#[path = "solid_abi_select.rs"]
mod solid_abi_select;
#[path = "solid_abi_uv.rs"]
mod solid_abi_uv;

pub use solid_abi_curves::*;
pub use solid_abi_deform::*;
pub use solid_abi_panel::*;
pub use solid_abi_select::*;
pub use solid_abi_uv::*;

pub const FLAG_CONSUME: u32 = 1 << 0;
/// For `mk_solid_transform`: treat `mat4_ptr` as 13 `f64` TRS+pivot values
/// `[tx, ty, tz, qx, qy, qz, qw, sx, sy, sz, px, py, pz]`, applying `T(t) * R(q) * S(s) * T(-p)`.
pub const FLAG_TRS_PIVOT: u32 = 1 << 1;

pub const EXPORT_FLAG_SPLIT_SEAMS: u32 = 1 << 0;
pub const EXPORT_FLAG_HAS_SHARP_ANGLE: u32 = 1 << 1;
pub const EXPORT_FLAG_HAS_BEVEL_BORROW: u32 = 1 << 2;
const EXPORT_FLAG_MASK: u32 =
    EXPORT_FLAG_SPLIT_SEAMS | EXPORT_FLAG_HAS_SHARP_ANGLE | EXPORT_FLAG_HAS_BEVEL_BORROW;

// Structured error site op IDs (`last_error_site = [op_id, batch_index, sub_code, aux]`).
const OP_GENERIC: i32 = 0;
const OP_SCATTER: i32 = 1;
const OP_CSG: i32 = 2;
const OP_SMOOTH_ADD: i32 = 3;
const OP_MERGE: i32 = 4;

const DEFAULT_WORK_BUDGET: f64 = 200_000_000.0;

struct RichError {
    kernel: KernelError,
    detail_json: Vec<u8>,
    hint: Vec<u8>,
}

impl RichError {
    fn from_domain(field: &str, code: &str, message: String, detail_json: String, hint: Option<String>) -> Self {
        let trimmed = detail_json.trim();
        let detail_bytes = if trimmed.is_empty() || trimmed == "{}" {
            Vec::new()
        } else {
            trimmed.as_bytes().to_vec()
        };
        Self {
            kernel: KernelError::new(KernelErrorCode::from_modeling_code(code), field, message),
            detail_json: detail_bytes,
            hint: hint.unwrap_or_default().into_bytes(),
        }
    }

    fn with_hint(mut self, hint: &str) -> Self {
        if self.hint.is_empty() {
            self.hint = hint.as_bytes().to_vec();
        }
        self
    }
}

impl From<KernelError> for RichError {
    fn from(kernel: KernelError) -> Self {
        Self {
            kernel,
            detail_json: Vec::new(),
            hint: Vec::new(),
        }
    }
}

impl KernelRuntime {
    fn alloc_scope_id(&mut self) -> u32 {
        let mut id = self.next_scope_token;
        loop {
            if id != 0 && id != u32::MAX && !self.scopes.contains_key(&id) {
                self.next_scope_token = id.wrapping_add(1).max(1);
                return id;
            }
            id = id.wrapping_add(1);
            if id == 0 || id == u32::MAX {
                id = 1;
            }
        }
    }

    fn current_alloc_scope(&self) -> u32 {
        self.explicit_alloc_scope
            .unwrap_or_else(|| self.scope_order.last().copied().unwrap_or(0))
    }

    fn push_scope(&mut self) -> u32 {
        let id = self.alloc_scope_id();
        let parent = self.scope_order.last().copied().unwrap_or(0);
        self.scopes.insert(
            id,
            ScopeRecord {
                parent,
                handles: BTreeSet::new(),
            },
        );
        self.scope_order.push(id);
        id
    }

    fn select_scope(&mut self, scope_id: u32) -> Result<u32, KernelError> {
        if scope_id != 0 && (scope_id == u32::MAX || !self.scopes.contains_key(&scope_id)) {
            return Err(KernelError::precondition(
                "scope",
                "solid scope id is invalid or already closed",
            ));
        }
        let prev = self.explicit_alloc_scope.unwrap_or(0);
        self.explicit_alloc_scope = if scope_id == 0 { None } else { Some(scope_id) };
        Ok(prev)
    }

    fn detach_owner(&mut self, h: u64) {
        if let Some(owner) = self.solid_owner.remove(&h) {
            if owner != 0 {
                if let Some(rec) = self.scopes.get_mut(&owner) {
                    rec.handles.remove(&h);
                }
            }
        }
    }

    fn pop_scope(&mut self, token: u32, keep: &HashSet<u64>) -> Result<u32, KernelError> {
        let Some(rec) = self.scopes.remove(&token) else {
            return Err(KernelError::precondition(
                "scope",
                "solid scope id is invalid or already closed",
            ));
        };
        self.scope_order.retain(|&id| id != token);
        if self.explicit_alloc_scope == Some(token) {
            self.explicit_alloc_scope = None;
        }
        let live_parent = if rec.parent != 0 && self.scopes.contains_key(&rec.parent) {
            rec.parent
        } else {
            0
        };
        for child in self.scopes.values_mut() {
            if child.parent == token {
                child.parent = live_parent;
            }
        }
        let mut dropped = 0u32;
        for h in rec.handles {
            self.solid_owner.remove(&h);
            if keep.contains(&h) {
                if self.protocol.meshes.get(forgeax_modeling_kernel::arena::Handle(h)).is_some() {
                    if live_parent != 0 {
                        if let Some(parent_rec) = self.scopes.get_mut(&live_parent) {
                            parent_rec.handles.insert(h);
                        }
                    }
                    // Keep root-promoted handles tagged as unscoped solid handles (owner = 0).
                    self.solid_owner.insert(h, live_parent);
                }
            } else if self
                .protocol
                .meshes
                .remove(forgeax_modeling_kernel::arena::Handle(h))
                .is_some()
            {
                dropped += 1;
            }
        }
        Ok(dropped)
    }

    fn insert_solid(&mut self, mesh: EditMesh) -> u64 {
        let h = self.protocol.meshes.insert(mesh).0;
        let owner = self.current_alloc_scope();
        if owner != 0 {
            if let Some(rec) = self.scopes.get_mut(&owner) {
                rec.handles.insert(h);
            }
        }
        self.solid_owner.insert(h, owner);
        h
    }

    fn check_can_consume_solid(&self, h: u64) -> Result<(), KernelError> {
        let Some(&owner) = self.solid_owner.get(&h) else {
            return Err(
                if self
                    .protocol
                    .meshes
                    .get(forgeax_modeling_kernel::arena::Handle(h))
                    .is_some()
                {
                    KernelError::precondition(
                        "handle",
                        "cannot consume a legacy/protocol mesh handle via solid ABI",
                    )
                } else {
                    KernelError::invalid_handle()
                },
            );
        };
        if owner != self.current_alloc_scope() {
            return Err(KernelError::precondition(
                "handle",
                "cannot consume a solid handle owned by a different scope",
            ));
        }
        Ok(())
    }

    fn remove_solid(&mut self, h: u64) -> Result<EditMesh, KernelError> {
        if !self.solid_owner.contains_key(&h) {
            return Err(
                if self
                    .protocol
                    .meshes
                    .get(forgeax_modeling_kernel::arena::Handle(h))
                    .is_some()
                {
                    KernelError::precondition(
                        "handle",
                        "cannot drop a legacy/protocol mesh handle via solid ABI",
                    )
                } else {
                    KernelError::invalid_handle()
                },
            );
        }
        let mesh = self
            .protocol
            .meshes
            .remove(forgeax_modeling_kernel::arena::Handle(h))
            .ok_or_else(KernelError::invalid_handle)?;
        self.detach_owner(h);
        Ok(mesh)
    }
}

#[inline]
fn solid_produce(op: impl FnOnce(&mut KernelRuntime) -> Result<u64, (RichError, [i32; 4])>) -> u64 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        match op(&mut rt) {
            Ok(h) => h,
            Err((err, site)) => {
                rt.set_rich_error(err.kernel, err.detail_json, err.hint, site);
                0
            }
        }
    })
}

#[inline]
fn solid_status(op: impl FnOnce(&mut KernelRuntime) -> Result<i32, KernelError>) -> i32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        match op(&mut rt) {
            Ok(v) => v,
            Err(err) => {
                let code = err.code as i32;
                rt.set_rich_error(err, Vec::new(), Vec::new(), [OP_GENERIC, -1, code, 0]);
                -1
            }
        }
    })
}

#[inline]
fn plain_err(err: KernelError) -> (RichError, [i32; 4]) {
    let code = err.code as i32;
    (RichError::from(err), [OP_GENERIC, -1, code, 0])
}

#[inline]
fn rich_err(err: RichError) -> (RichError, [i32; 4]) {
    let code = err.kernel.code as i32;
    (err, [OP_GENERIC, -1, code, 0])
}

fn bevel_err(field: &str, err: BevelError) -> RichError {
    RichError::from_domain(field, err.code, err.message, err.detail_json, err.hint)
}

fn bool_err(err: forgeax_modeling_kernel::ops::fxem_jobs::FxemJobError) -> RichError {
    RichError::from_domain("boolean", err.code, err.message, err.detail_json, err.hint)
}

fn read_optional_slot_name(ptr: u32, len: u32) -> Result<Option<String>, KernelError> {
    if ptr == 0 || len == 0 {
        return Ok(None);
    }
    let bytes = unsafe { input_slice::<u8>(ptr, len as usize) };
    let name = std::str::from_utf8(bytes)
        .map_err(|_| KernelError::invalid_value("slotName", "invalid UTF-8"))?;
    if name.trim().is_empty() {
        return Err(KernelError::invalid_value(
            "slotName",
            "material slot name must be non-empty",
        ));
    }
    Ok(Some(name.to_string()))
}

fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn fmt_json_vec3(v: [f64; 3]) -> String {
    format!(
        "[{},{},{}]",
        fmt_json_f64(v[0]),
        fmt_json_f64(v[1]),
        fmt_json_f64(v[2])
    )
}

fn fmt_bounds_json(min: [f64; 3], max: [f64; 3]) -> String {
    let size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    let center = [
        0.5 * (min[0] + max[0]),
        0.5 * (min[1] + max[1]),
        0.5 * (min[2] + max[2]),
    ];
    format!(
        "{{\"min\":{},\"max\":{},\"size\":{},\"center\":{}}}",
        fmt_json_vec3(min),
        fmt_json_vec3(max),
        fmt_json_vec3(size),
        fmt_json_vec3(center)
    )
}

fn splice_json_fields(base: &str, fields: &str) -> String {
    let trimmed = base.trim();
    if fields.is_empty() {
        return trimmed.to_string();
    }
    if trimmed.is_empty() || trimmed == "{}" {
        return format!("{{{fields}}}");
    }
    if let Some(body) = trimmed.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
        if body.trim().is_empty() {
            return format!("{{{fields}}}");
        }
        return format!("{{{body},{fields}}}");
    }
    format!("{{{fields}}}")
}

fn enrich_csg_step_error(
    target: &EditMesh,
    tool: &EditMesh,
    batch_index: usize,
    err: forgeax_modeling_kernel::ops::fxem_jobs::FxemJobError,
) -> RichError {
    let is_no_effect = err.code == "model-op-no-effect";
    let mut extra = vec![format!("\"batchIndex\":{batch_index}")];
    let mut hint = err.hint;
    if let Ok((status, dist, _, _)) = clearance_solid(target, tool) {
        let status_code = status as i32;
        let relation = match status {
            SpatialRelation::Disjoint => "disjoint",
            SpatialRelation::Penetrating => "penetrating",
            SpatialRelation::Touching => "touching",
            SpatialRelation::Contained => "contained",
        };
        let penetrating = status == SpatialRelation::Penetrating;
        extra.push(format!("\"clearanceStatus\":{status_code}"));
        extra.push(format!("\"relation\":\"{relation}\""));
        extra.push(format!("\"gap\":{}", fmt_json_f64(dist)));
        extra.push(format!("\"penetrating\":{penetrating}"));
        if is_no_effect && status == SpatialRelation::Disjoint && dist.is_finite() && dist > 0.0 {
            let label = if batch_index == 0 {
                "target"
            } else {
                "intermediate target"
            };
            hint = Some(format!(
                "tool[{batch_index}] does not overlap {label} (gap {dist:.4} m); move tool toward targetBounds.center"
            ));
        }
    }
    if let Ok(rep) = inspect_solid(target) {
        extra.push(format!(
            "\"targetBounds\":{}",
            fmt_bounds_json(rep.min, rep.max)
        ));
    }
    if let Ok(rep) = inspect_solid(tool) {
        extra.push(format!(
            "\"toolBounds\":{}",
            fmt_bounds_json(rep.min, rep.max)
        ));
    }
    let detail = splice_json_fields(&err.detail_json, &extra.join(","));
    RichError::from_domain("boolean", err.code, err.message, detail, hint)
}

fn format_shell_report(report: &ShellFullReport) -> Vec<u8> {
    let mut parts: Vec<String> = report
        .diagnostics
        .iter()
        .map(|d| {
            format!(
                "{{\"severity\":{},\"message\":{},\"detail\":{}}}",
                json_escape(d.severity),
                json_escape(&d.message),
                d.detail_json
            )
        })
        .collect();
    if report.clamped || report.max_thickness.is_some() {
        let limited_by = match report.limited_by {
            Some(r) => json_escape(r),
            None => "null".to_string(),
        };
        let max_t = match report.max_thickness {
            Some(v) => fmt_json_f64(v),
            None => "null".to_string(),
        };
        let severity = if report.clamped { "warn" } else { "info" };
        let msg = if report.clamped {
            format!(
                "shell thickness clamped from {} to {}",
                report.requested_thickness, report.applied_thickness
            )
        } else {
            format!("shell thickness applied: {}", report.applied_thickness)
        };
        parts.push(format!(
            "{{\"severity\":{},\"message\":{},\"detail\":{{\"requestedThickness\":{},\"appliedThickness\":{},\"clamped\":{},\"limitedBy\":{},\"maxThickness\":{}}}}}",
            json_escape(severity),
            json_escape(&msg),
            fmt_json_f64(report.requested_thickness),
            fmt_json_f64(report.applied_thickness),
            report.clamped,
            limited_by,
            max_t,
        ));
    }
    if parts.is_empty() {
        Vec::new()
    } else {
        format!("[{}]", parts.join(",")).into_bytes()
    }
}

fn remesh_constraint_level(c: ConstraintLevel) -> RemeshConstraintLevel {
    match c {
        ConstraintLevel::Free => RemeshConstraintLevel::Free,
        ConstraintLevel::Keep => RemeshConstraintLevel::Slide,
        ConstraintLevel::Pin => RemeshConstraintLevel::Pin,
    }
}

fn remesh_constraints_from_preserve(p: PreserveConstraints) -> RemeshJobConstraints {
    RemeshJobConstraints {
        boundary: remesh_constraint_level(p.boundary),
        sharp: remesh_constraint_level(p.sharp),
        seam: remesh_constraint_level(p.seam),
        material: remesh_constraint_level(p.material),
        label: remesh_constraint_level(p.label),
    }
}

fn fmt_blocked_breakdown(b: Option<BlockedCollapseBreakdown>) -> String {
    match b {
        None => "null".to_string(),
        Some(x) => format!(
            "{{\"boundary\":{},\"sharp\":{},\"seam\":{},\"material\":{},\"label\":{},\"border\":{},\"linkCondition\":{},\"foldover\":{},\"maxAspect\":{},\"maxValence\":{},\"clearance\":{}}}",
            x.boundary,
            x.sharp,
            x.seam,
            x.material,
            x.label,
            x.border,
            x.link_condition,
            x.foldover,
            x.max_aspect,
            x.max_valence,
            x.clearance,
        ),
    }
}

fn format_remesh_report(op: &str, m: &RemeshJobMetrics) -> Vec<u8> {
    let severity = if m.target_met { "info" } else { "warn" };
    let msg = if m.target_met {
        format!("{op} reached {} triangle(s)", m.triangles_after)
    } else {
        format!(
            "{op} stopped at {} triangle(s) (reason: {})",
            m.triangles_after,
            m.unmet_reason.as_str()
        )
    };
    format!(
        "[{{\"severity\":{},\"message\":{},\"detail\":{{\"trianglesBefore\":{},\"trianglesAfter\":{},\"targetMet\":{},\"unmetReason\":{},\"blockedBreakdown\":{}}}}}]",
        json_escape(severity),
        json_escape(&msg),
        m.triangles_before,
        m.triangles_after,
        m.target_met,
        json_escape(m.unmet_reason.as_str()),
        fmt_blocked_breakdown(m.blocked_breakdown),
    )
    .into_bytes()
}

fn format_bevel_diagnostics(rep: &BevelFullReport) -> Vec<u8> {
    if rep.clamped_count == 0 {
        return Vec::new();
    }
    let msg = format!(
        "{} of {} bevelled edge(s) were clamped below width {} (smallest {}) so no face inverts, folds or crosses",
        rep.clamped_count, rep.total_edges, rep.requested, rep.min_width
    );
    format!(
        "[{{\"severity\":\"warn\",\"message\":{},\"detail\":{{\"requested\":{},\"clamped\":{},\"minWidth\":{}}}}}]",
        json_escape(&msg),
        fmt_json_f64(rep.requested),
        rep.clamped_count,
        fmt_json_f64(rep.min_width)
    )
    .into_bytes()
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
    let det = mat4_det3(m);
    if !det.is_finite() || det.abs() <= 1e-18 {
        return Err(KernelError::invalid_value(
            "scale",
            "transform matrix is singular (zero or degenerate scale)",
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
    if det < 0.0 {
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
    if sx == 0.0 || sy == 0.0 || sz == 0.0 {
        return Err(KernelError::invalid_value(
            "scale",
            "scale factors must be non-zero",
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

// =========================================================================
// 2. Lifecycle & Scope Arena (6 exports)
//    (Shared scratch, error/report, and BuiltMesh metadata live in legacy.rs.)
// =========================================================================

#[no_mangle]
pub extern "C" fn mk_solid_drop(h: u64) -> i32 {
    solid_status(|rt| {
        rt.remove_solid(h)?;
        Ok(0)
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
    RT.with(|rt| rt.borrow().solid_owner.len() as u32)
}

#[no_mangle]
pub extern "C" fn mk_solid_scope_push() -> u32 {
    RT.with(|rt| rt.borrow_mut().push_scope())
}

#[no_mangle]
pub extern "C" fn mk_solid_scope_select(scope_id: u32) -> u32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        match rt.select_scope(scope_id) {
            Ok(prev) => prev,
            Err(err) => {
                let code = err.code as i32;
                rt.set_rich_error(
                    err,
                    Vec::new(),
                    Vec::new(),
                    [OP_GENERIC, -1, code, scope_id as i32],
                );
                u32::MAX
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_scope_pop(token: u32, keep_ptr: u32, keep_count: u32) -> u32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        let keep: HashSet<u64> = if keep_ptr == 0 || keep_count == 0 {
            HashSet::new()
        } else {
            unsafe { input_slice::<u64>(keep_ptr, keep_count as usize) }
                .iter()
                .copied()
                .collect()
        };
        match rt.pop_scope(token, &keep) {
            Ok(dropped) => dropped,
            Err(err) => {
                let code = err.code as i32;
                rt.set_rich_error(
                    err,
                    Vec::new(),
                    Vec::new(),
                    [OP_GENERIC, -1, code, token as i32],
                );
                u32::MAX
            }
        }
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
            [seg_x, seg_y, seg_z],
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
            radial_segs,
            height_segs,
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
            seg_w,
            seg_h,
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
        if radial_segs < 3 {
            return Err(plain_err(KernelError::invalid_value(
                "radialSegments",
                "cone radial segments must be >= 3",
            )));
        }
        append_cone(
            &mut mesh,
            radius,
            height,
            radial_segs,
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
            radial_segs,
            tubular_segs,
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
            steps as usize,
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
            segs,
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
        let mut mesh = EditMesh::new();
        append_loft_ext(
            &mut mesh,
            &sections,
            capped && !closed,
            closed,
            Attribution::default(),
        )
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
        if (flags & FLAG_CONSUME) != 0 && target_h != 0 {
            rt.check_can_consume_solid(target_h).map_err(plain_err)?;
        }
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
                    (RichError::from(e), [OP_SCATTER, i as i32, code, count as i32])
                })?;
            let mut inst = src_template.clone();
            apply_mat4_in_place(&mut inst, &m).map_err(|e| {
                let code = e.code as i32;
                (RichError::from(e), [OP_SCATTER, i as i32, code, count as i32])
            })?;
            match scatter_op {
                0 => {
                    append_mesh(&mut acc, &inst, [0.0; 3], Attribution::default()).map_err(|e| {
                        let code = e.code as i32;
                        (RichError::from(e), [OP_SCATTER, i as i32, code, count as i32])
                    })?;
                }
                1 => {
                    boolean_op_full(&mut acc, Some(&inst), BooleanJobOp::Union, &bool_opts)
                        .map_err(|e| {
                            let ke = bool_err(e);
                            let code = ke.kernel.code as i32;
                            (ke, [OP_SCATTER, i as i32, code, count as i32])
                        })?;
                }
                2 => {
                    boolean_op_full(&mut acc, Some(&inst), BooleanJobOp::Difference, &bool_opts)
                        .map_err(|e| {
                            let ke = bool_err(e);
                            let code = ke.kernel.code as i32;
                            (ke, [OP_SCATTER, i as i32, code, count as i32])
                        })?;
                }
                3 => {
                    boolean_op_full(&mut acc, Some(&inst), BooleanJobOp::Intersection, &bool_opts)
                        .map_err(|e| {
                            let ke = bool_err(e);
                            let code = ke.kernel.code as i32;
                            (ke, [OP_SCATTER, i as i32, code, count as i32])
                        })?;
                }
                _ => unreachable!(),
            }
        }
        if (flags & FLAG_CONSUME) != 0 && target_h != 0 {
            let _ = rt.remove_solid(target_h);
        }
        Ok(rt.insert_solid(acc))
    })
}

fn exec_solid_csg(
    target_h: u64,
    csg_op: u8,
    tools_ptr: u32,
    tool_count: u32,
    slot_name_ptr: u32,
    slot_name_len: u32,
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
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(target_h).map_err(plain_err)?;
        }
        let material = read_optional_slot_name(slot_name_ptr, slot_name_len).map_err(plain_err)?;
        let tool_handles = unsafe { input_slice::<u64>(tools_ptr, tool_count as usize) }.to_vec();
        let mut work = rt.mesh(target_h).map_err(plain_err)?.clone();
        let opts = BooleanFullOptions {
            tolerance,
            material,
            ..BooleanFullOptions::default()
        };
        for (i, &th) in tool_handles.iter().enumerate() {
            let tool = rt.mesh(th).map_err(|e| {
                let code = e.code as i32;
                (RichError::from(e), [OP_CSG, i as i32, code, tool_count as i32])
            })?;
            boolean_op_full(&mut work, Some(tool), op, &opts).map_err(|e| {
                let ke = enrich_csg_step_error(&work, tool, i, e);
                let code = ke.kernel.code as i32;
                (ke, [OP_CSG, i as i32, code, tool_count as i32])
            })?;
        }
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(target_h);
        }
        Ok(rt.insert_solid(work))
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
    exec_solid_csg(target_h, csg_op, tools_ptr, tool_count, 0, 0, flags, tolerance)
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_csg_mat(
    target_h: u64,
    csg_op: u8,
    tools_ptr: u32,
    tool_count: u32,
    slot_name_ptr: u32,
    slot_name_len: u32,
    flags: u32,
    tolerance: f64,
) -> u64 {
    exec_solid_csg(
        target_h,
        csg_op,
        tools_ptr,
        tool_count,
        slot_name_ptr,
        slot_name_len,
        flags,
        tolerance,
    )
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
        if (flags & FLAG_CONSUME) != 0 {
            for &h in &handles {
                rt.check_can_consume_solid(h).map_err(plain_err)?;
            }
        }
        let mut combined = EditMesh::new();
        for (i, &h) in handles.iter().enumerate() {
            let src = rt.mesh(h).map_err(|e| {
                let code = e.code as i32;
                (RichError::from(e), [OP_SMOOTH_ADD, i as i32, code, count as i32])
            })?;
            append_mesh(&mut combined, src, [0.0; 3], Attribution::default()).map_err(|e| {
                let code = e.code as i32;
                (RichError::from(e), [OP_SMOOTH_ADD, i as i32, code, count as i32])
            })?;
        }
        let all_faces = combined.faces();
        if band < 1 {
            return Err(plain_err(KernelError::invalid_value(
                "band",
                "voxel band width must be >= 1",
            )));
        }
        let field = build_voxel_field(
            &combined,
            &all_faces,
            &VoxelFieldOptions {
                voxel_size,
                band,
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
            let mut seen = HashSet::new();
            for h in handles {
                if seen.insert(h) {
                    let _ = rt.remove_solid(h);
                }
            }
        }
        Ok(rt.insert_solid(surf.mesh))
    })
}

// =========================================================================
// 5. Semantic-Direction Edits (5 exports)
// =========================================================================

#[allow(clippy::too_many_arguments)]
fn exec_solid_bevel(
    h: u64,
    dir_mask: u16,
    angle_deg: f64,
    dihedral_deg: f64,
    width: f64,
    segments: u32,
    slot_name_ptr: u32,
    slot_name_len: u32,
    flags: u32,
    tolerance: f64,
) -> u64 {
    solid_produce(|rt| {
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let slot_name = read_optional_slot_name(slot_name_ptr, slot_name_len).map_err(plain_err)?;
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let edges = resolve_dir_edges(&work, dir_mask, angle_deg, dihedral_deg).map_err(plain_err)?;
        let material = slot_name.as_deref().map(|s| work.name_index_material(s));
        if segments < 1 {
            return Err(plain_err(KernelError::invalid_value(
                "segments",
                "bevel segments must be >= 1",
            )));
        }
        let opts = BevelFullOptions {
            width,
            segments: segments as usize,
            material,
            tolerance,
            per_edge: BTreeMap::new(),
        };
        let report = bevel_full(&mut work, &edges, &opts, Attribution::default())
            .map_err(|e| rich_err(bevel_err("bevel", e)))?;
        rt.set_op_report(format_bevel_diagnostics(&report));
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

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
    exec_solid_bevel(
        h,
        dir_mask,
        angle_deg,
        dihedral_deg,
        width,
        segments,
        0,
        0,
        flags,
        tolerance,
    )
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_bevel_mat(
    h: u64,
    dir_mask: u16,
    angle_deg: f64,
    dihedral_deg: f64,
    width: f64,
    segments: u32,
    slot_name_ptr: u32,
    slot_name_len: u32,
    flags: u32,
    tolerance: f64,
) -> u64 {
    exec_solid_bevel(
        h,
        dir_mask,
        angle_deg,
        dihedral_deg,
        width,
        segments,
        slot_name_ptr,
        slot_name_len,
        flags,
        tolerance,
    )
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_inset(
    h: u64,
    dir_mask: u16,
    angle_deg: f64,
    thickness: f64,
    depth: f64,
    region_mode: u8,
    slot_name_ptr: u32,
    slot_name_len: u32,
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
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let slot_name = read_optional_slot_name(slot_name_ptr, slot_name_len).map_err(plain_err)?;
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = resolve_dir_faces(&work, dir_mask, angle_deg).map_err(plain_err)?;
        // Track generated face IDs directly from inset_faces/extrude_faces (zero label pollution or rescan).
        let (inner, _rim) = inset_faces(&mut work, &faces, thickness, mode, 0).map_err(|e| {
            let rich = RichError::from(e);
            let rich = if rich.kernel.field == "thickness" {
                rich.with_hint("pass a finite positive inset thickness (thickness > 0)")
            } else {
                rich
            };
            rich_err(rich)
        })?;
        let target_mat_faces = if depth != 0.0 && !inner.is_empty() {
            let (top, _side) = extrude_faces(&mut work, &inner, depth, mode, 0).map_err(plain_err)?;
            top
        } else {
            inner
        };
        if let Some(slot) = slot_name.as_deref() {
            set_material_faces(&mut work, &target_mat_faces, slot).map_err(plain_err)?;
        }
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_extrude(
    h: u64,
    dir_mask: u16,
    angle_deg: f64,
    distance: f64,
    region_mode: u8,
    slot_name_ptr: u32,
    slot_name_len: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let mode = RegionMode::from_u8(region_mode).ok_or_else(|| {
            plain_err(KernelError::invalid_value(
                "regionMode",
                "expected 0 (merged), 1 (perFace), or 2 (perIsland)",
            ))
        })?;
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let slot_name = read_optional_slot_name(slot_name_ptr, slot_name_len).map_err(plain_err)?;
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = resolve_dir_faces(&work, dir_mask, angle_deg).map_err(plain_err)?;
        let (top, _side) = extrude_faces(&mut work, &faces, distance, mode, 0).map_err(plain_err)?;
        if let Some(slot) = slot_name.as_deref() {
            set_material_faces(&mut work, &top, slot).map_err(plain_err)?;
        }
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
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
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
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
        let report = shell_full(&mut work, &all_faces, &open_faces, &opts)
            .map_err(|e| rich_err(bevel_err("shell", e)))?;
        rt.set_op_report(format_shell_report(&report));
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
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
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        if iterations < 1 {
            return Err(plain_err(KernelError::invalid_value(
                "iterations",
                "remesh iterations must be >= 1",
            )));
        }
        let src = rt.mesh(h).map_err(plain_err)?;
        let params = RemeshJobParams {
            operation: RemeshJobOp::Isotropic,
            faces: None,
            constraints: remesh_constraints_from_preserve(parse_constraints(constraint_bits)),
            quadric: RemeshQuadricKind::Volume,
            target_faces: None,
            max_error: None,
            clearance: None,
            max_aspect: None,
            max_valence: None,
            silhouette_eyes: Vec::new(),
            silhouette_weight: None,
            target_edge_length: Some(target_edge),
            adaptive: None,
            iterations: Some(iterations as usize),
            smoothing: Some(0.5),
            direction: None,
        };
        let out = run_remesh_job_with_cancel(src, &params, DEFAULT_WORK_BUDGET, None)
            .map_err(plain_err)?;
        rt.set_op_report(format_remesh_report("remesh", &out.metrics));
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(out.mesh))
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
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let src = rt.mesh(h).map_err(plain_err)?;
        let params = RemeshJobParams {
            operation: RemeshJobOp::Simplify,
            faces: None,
            constraints: remesh_constraints_from_preserve(parse_constraints(constraint_bits)),
            quadric: RemeshQuadricKind::Volume,
            target_faces: (target_tris > 0).then_some(target_tris as usize),
            max_error: (max_error.is_finite() && max_error > 0.0).then_some(max_error),
            clearance: None,
            max_aspect: None,
            max_valence: None,
            silhouette_eyes: Vec::new(),
            silhouette_weight: None,
            target_edge_length: None,
            adaptive: None,
            iterations: None,
            smoothing: None,
            direction: None,
        };
        let out = run_remesh_job_with_cancel(src, &params, DEFAULT_WORK_BUDGET, None)
            .map_err(plain_err)?;
        rt.set_op_report(format_remesh_report("simplify", &out.metrics));
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(out.mesh))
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
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = work.faces();
        if uv_mode != 2 {
            if resolution < 16 {
                return Err(plain_err(KernelError::invalid_value(
                    "resolution",
                    "UV atlas resolution must be >= 16",
                )));
            }
            if !padding_px.is_finite() || padding_px < 0.0 {
                return Err(plain_err(KernelError::invalid_value(
                    "paddingPx",
                    "UV padding must be finite and >= 0",
                )));
            }
        }
        match uv_mode {
            0 => {
                auto_uv(
                    &mut work,
                    &faces,
                    seam_angle_deg,
                    true,
                    resolution,
                    padding_px as f64,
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
                        resolution,
                        padding_px as f64,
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
                        resolution,
                        padding_px as f64,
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
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Project box UV0 coordinates directly into the Rust mesh corner channel using canonical meters-per-UV `uv_scale`.
#[no_mangle]
pub extern "C" fn mk_solid_project_box_uv(h: u64, uv_scale: f64, flags: u32) -> u64 {
    solid_produce(|rt| {
        if !uv_scale.is_finite() || uv_scale <= 0.0 {
            return Err(plain_err(KernelError::invalid_value(
                "scale",
                "box UV scale must be finite and > 0",
            )));
        }
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = work.faces();
        project_uv(
            &mut work,
            &faces,
            ProjectionMode::Box,
            0,
            uv_scale,
            CornerChannelKind::Uv0,
        )
        .map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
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
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut mesh = rt.mesh(h).map_err(plain_err)?.clone();
        apply_solid_normals(&mut mesh, normal_mode, sharp_angle_deg).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(mesh))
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
        if (flags & FLAG_CONSUME) != 0 {
            for &h in &handles {
                rt.check_can_consume_solid(h).map_err(plain_err)?;
            }
        }
        let mut combined = EditMesh::new();
        for (i, &h) in handles.iter().enumerate() {
            let src = rt.mesh(h).map_err(|e| {
                let code = e.code as i32;
                (RichError::from(e), [OP_MERGE, i as i32, code, count as i32])
            })?;
            append_mesh(&mut combined, src, [0.0; 3], Attribution::default()).map_err(|e| {
                let code = e.code as i32;
                (RichError::from(e), [OP_MERGE, i as i32, code, count as i32])
            })?;
        }
        if (flags & FLAG_CONSUME) != 0 {
            let mut seen = HashSet::new();
            for h in handles {
                if seen.insert(h) {
                    let _ = rt.remove_solid(h);
                }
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
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut mesh = rt.mesh(h).map_err(plain_err)?.clone();
        apply_mat4_in_place(&mut mesh, &m).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(mesh))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_mirror(h: u64, axis: u8, weld_dist: f64, flags: u32) -> u64 {
    solid_produce(|rt| {
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        mirror(&mut work, axis, weld_dist).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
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
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let faces = resolve_dir_faces(&work, dir_mask, angle_deg).map_err(plain_err)?;
        set_material_faces(&mut work, &faces, &slot_name).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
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
        f64s[7..10].copy_from_slice(&rep.area_centroid);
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

/// Encode live-face material slot names as length-prefixed UTF-8 `[u32 len, bytes...]*`
/// and write `[ptr, byte_len, count]` to `out_meta_ptr`.
#[no_mangle]
pub extern "C" fn mk_solid_materials(h: u64, out_meta_ptr: u32) -> i32 {
    solid_status(|rt| {
        if out_meta_ptr == 0 {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "out",
                "output pointer must be non-null",
            ));
        }
        let names = used_material_names(rt.mesh(h)?);
        let total: usize = names.iter().map(|n| 4 + n.len()).sum();
        rt.last_materials.clear();
        rt.last_materials.reserve(total);
        for name in &names {
            rt.last_materials
                .extend_from_slice(&(name.len() as u32).to_le_bytes());
            rt.last_materials.extend_from_slice(name.as_bytes());
        }
        let out = unsafe { output_slice::<u32>(out_meta_ptr, 3) };
        out[0] = rt.last_materials.as_ptr() as u32;
        out[1] = rt.last_materials.len() as u32;
        out[2] = names.len() as u32;
        Ok(0)
    })
}

/// Packed topology & solid-validity flags for `h`:
/// - bit 0: `watertight` (closed topological shell)
/// - bit 1: `manifold` (no non-manifold edges/vertices and no degenerate faces)
/// - bit 2: `valid_solid` (`watertight && manifold && finite volume > 0`)
/// - bits 8..11: `VolumeUnavailableReason` (`0` = available)
#[no_mangle]
pub extern "C" fn mk_solid_inspect_flags(h: u64) -> i32 {
    solid_status(|rt| {
        let rep = inspect_solid(rt.mesh(h)?)?;
        let reason_code = rep.volume_unavailable_reason.map_or(0i32, |r| r as i32);
        let flags = i32::from(rep.watertight)
            | (i32::from(rep.manifold) << 1)
            | (i32::from(rep.valid_solid) << 2)
            | (reason_code << 8);
        Ok(flags)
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
        let (relation, dist, pt_a, pt_b) = clearance_solid(rt.mesh(a_h)?, rt.mesh(b_h)?)?;
        if out_f64_ptr != 0 {
            let f64s = unsafe { output_slice::<f64>(out_f64_ptr, 7) };
            f64s[0] = dist;
            f64s[1..4].copy_from_slice(&pt_a);
            f64s[4..7].copy_from_slice(&pt_b);
        }
        Ok(relation as i32)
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
        let (relation, dist, _, _) = clearance_solid(rt.mesh(a_h)?, rt.mesh(b_h)?)?;
        if out_f64_ptr != 0 {
            let f64s = unsafe { output_slice::<f64>(out_f64_ptr, 1) };
            f64s[0] = dist;
        }
        let status = relation as i32;
        let hit = (status == 1 || status == 3) && dist >= gap_min && dist <= gap_max;
        Ok(i32::from(hit))
    })
}

// =========================================================================
// 8. Authoritative Render Export via BuiltMesh Views (2 exports)
// =========================================================================

fn resolve_solid_export_normals(
    normal_mode: u8,
    sharp_angle_deg: f64,
    bevel_borrow_deg: f64,
    flags: u32,
) -> Result<NormalMode, KernelError> {
    if (flags & !EXPORT_FLAG_MASK) != 0 {
        return Err(KernelError::invalid_value(
            "flags",
            "unsupported export flag bits",
        ));
    }
    let has_bevel_borrow = (flags & EXPORT_FLAG_HAS_BEVEL_BORROW) != 0;
    if has_bevel_borrow && normal_mode != 2 {
        return Err(KernelError::invalid_value(
            "bevelBorrowDeg",
            "bevelBorrowDeg is only valid with weighted normals",
        ));
    }
    let split = if (flags & EXPORT_FLAG_SPLIT_SEAMS) != 0 {
        Some(NormalSplit::Seams)
    } else {
        None
    };
    let explicit_sharp = if (flags & EXPORT_FLAG_HAS_SHARP_ANGLE) != 0 {
        Some(sharp_angle_deg)
    } else {
        None
    };
    let shading = match normal_mode {
        0 => NormalShading::Flat,
        1 => NormalShading::Smooth,
        2 => NormalShading::Weighted {
            bevel_borrow: has_bevel_borrow.then_some(bevel_borrow_deg),
            face_weight: BTreeMap::new(),
        },
        3 => NormalShading::AutoSmooth {
            angle: sharp_angle_deg,
        },
        _ => {
            return Err(KernelError::invalid_value(
                "normalMode",
                "expected 0 (flat), 1 (smooth), 2 (weighted), or 3 (autoSmooth)",
            ));
        }
    };
    Ok(NormalMode {
        shading,
        split,
        sharp_angle_deg: if normal_mode == 3 {
            None
        } else {
            explicit_sharp
        },
    })
}

fn export_solid_render_impl(
    rt: &mut KernelRuntime,
    h: u64,
    output_mode: u8,
    normal_mode: u8,
    sharp_angle_deg: f64,
    bevel_borrow_deg: f64,
    flags: u32,
) -> Result<i32, KernelError> {
    let mode = OutputMode::from_u8(output_mode)
        .ok_or_else(|| KernelError::invalid_value("outputMode", "invalid output mode"))?;
    let normals =
        resolve_solid_export_normals(normal_mode, sharp_angle_deg, bevel_borrow_deg, flags)?;
    let opts = ExportMeshOptions {
        normals,
        ..Default::default()
    };
    let mesh = rt.mesh_mut(h)?;
    let built = export_mesh_to_built(mesh, &opts, mode, MissingUvPolicy::AutoUnwrap)
        .map_err(|e| e.into_kernel_error())?;
    mesh.last_built = Some(built);
    Ok(0)
}

#[no_mangle]
pub extern "C" fn mk_solid_export_render(
    h: u64,
    output_mode: u8,
    normal_mode: u8,
    sharp_angle_deg: f64,
) -> i32 {
    solid_status(|rt| export_solid_render_impl(rt, h, output_mode, normal_mode, sharp_angle_deg, 0.0, 0))
}

#[no_mangle]
pub extern "C" fn mk_solid_export_render_ext(
    h: u64,
    output_mode: u8,
    normal_mode: u8,
    sharp_angle_deg: f64,
    bevel_borrow_deg: f64,
    flags: u32,
) -> i32 {
    solid_status(|rt| {
        export_solid_render_impl(
            rt,
            h,
            output_mode,
            normal_mode,
            sharp_angle_deg,
            bevel_borrow_deg,
            flags,
        )
    })
}
