//! Direct FXEM-in / FXEM-out job wrappers for `boolean`, `remesh`, `subdivide`,
//! `skin.bind`, and `voxel`, allowing TypeScript compute jobs to pass canonical FXEM
//! snapshots straight into Rust and receive canonical FXEM bytes, compacted provenance,
//! and JSON metadata without decoding into JS `EditMesh`.

use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::{EditMesh, NONE};
use crate::ops::bevel_full::BevelError;
use crate::ops::boolean_job::{
    cavity_fault, run_boolean_job, BooleanJobOp, CavityFault, BOOLEAN_MAX_LOCATIONS,
};
use crate::ops::primitives::Attribution;
use crate::ops::remesh_job::{run_remesh_job, RemeshJobParams};
use crate::ops::subdivide::{subdivide_report, SubdivisionBoundary, SubdivisionScheme};
use crate::ops::voxel::{
    build_voxel_field, surface_nets_full, SdfGrid, VoxelFieldOptions, VoxelSign,
    VoxelSurfaceOptions, MAX_SDF_SAMPLES,
};
use crate::query::export_mesh::compact_edit_mesh_with_names;
use crate::skin::{
    bind_skin_geodesic_report, SkinBindParams, SkinBone, SKIN_INFLUENCES, SKIN_MAX_LOCATIONS,
};
use crate::uv::fxem::{decode_fxem, decode_fxem_with_names, encode_fxem, FxemNames};

// =========================================================================
// Shared Error & JSON Helpers
// =========================================================================

/// Structured modeling error returned by FXEM-direct job entrypoints,
/// matching `ModelingError` JSON conventions used by `uv_jobs.rs` and `bake_jobs.rs`.
#[derive(Debug, Clone)]
pub struct FxemJobError {
    pub code: &'static str,
    pub message: String,
    pub detail_json: String,
    pub hint: Option<String>,
}

impl FxemJobError {
    pub fn invalid_arg(
        message: impl Into<String>,
        detail_json: String,
        hint: Option<String>,
    ) -> Self {
        Self {
            code: "model-invalid-argument",
            message: message.into(),
            detail_json,
            hint,
        }
    }

    pub fn work_budget(budget: f64) -> Self {
        Self {
            code: "model-work-budget",
            message: "compute job stays within its work budget".to_string(),
            detail_json: format!("{{\"budget\":{}}}", json_f64(budget)),
            hint: None,
        }
    }

    pub fn from_kernel(err: KernelError) -> Self {
        let (code, kernel_code) = match err.code {
            KernelErrorCode::InvalidArgument => ("model-invalid-argument", "kernel-invalid-argument"),
            KernelErrorCode::InvalidValue => ("model-invalid-argument", "kernel-invalid-value"),
            KernelErrorCode::InvalidHandle => ("model-internal", "kernel-invalid-handle"),
            KernelErrorCode::Precondition => ("model-precondition", "kernel-precondition"),
            KernelErrorCode::Degenerate => ("model-degenerate", "kernel-degenerate"),
            KernelErrorCode::SelectionEmpty => ("model-selection-empty", "kernel-selection-empty"),
            KernelErrorCode::SelectionCardinality => {
                ("model-selection-cardinality", "kernel-selection-cardinality")
            }
            KernelErrorCode::WorkBudget => ("model-work-budget", "kernel-work-budget"),
            KernelErrorCode::Cancelled => ("model-cancelled", "kernel-cancelled"),
            KernelErrorCode::CapabilityUnavailable => {
                ("model-precondition", "kernel-capability-unavailable")
            }
            KernelErrorCode::Internal => ("model-internal", "kernel-internal"),
            KernelErrorCode::OpNoEffect => ("model-op-no-effect", "kernel-op-no-effect"),
            KernelErrorCode::Partial => ("model-partial", "kernel-partial"),
            KernelErrorCode::SolverDiverged => ("model-solver-diverged", "kernel-solver-diverged"),
        };
        let detail_json = format!(
            "{{\"field\":{},\"kernelCode\":{}}}",
            json_escape(&err.field),
            json_escape(kernel_code)
        );
        Self {
            code,
            message: err.reason,
            detail_json,
            hint: None,
        }
    }

    pub fn to_json(&self) -> String {
        let hint = match &self.hint {
            Some(h) => json_escape(h),
            None => "null".to_string(),
        };
        format!(
            "{{\"code\":{},\"message\":{},\"detail\":{},\"hint\":{}}}",
            json_escape(self.code),
            json_escape(&self.message),
            self.detail_json,
            hint
        )
    }
}

impl From<BevelError> for FxemJobError {
    fn from(e: BevelError) -> Self {
        Self {
            code: e.code,
            message: e.message,
            detail_json: e.detail_json,
            hint: e.hint,
        }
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

fn json_vec3(v: [f64; 3]) -> String {
    format!("[{},{},{}]", json_f64(v[0]), json_f64(v[1]), json_f64(v[2]))
}

/// Compact `mesh` preserving `names`, returning `(compacted_mesh, face_map, out_faces, out_verts)`
/// where `face_map[compacted_face] == original_face_id`.
fn compact_mesh_preserving_names(
    mesh: &EditMesh,
    names: &FxemNames,
) -> (EditMesh, Vec<u32>, usize, usize) {
    let default_empty = [String::new()];
    let default_mat = ["Default".to_string()];
    let src_tags: &[String] = if !names.tags.is_empty() {
        &names.tags
    } else {
        &mesh.tag_names
    };
    let src_labels: &[String] = if !names.labels.is_empty() {
        &names.labels
    } else if !mesh.label_names.is_empty() {
        &mesh.label_names
    } else {
        &default_empty
    };
    let src_roles: &[String] = if !names.roles.is_empty() {
        &names.roles
    } else if !mesh.role_names.is_empty() {
        &mesh.role_names
    } else {
        &default_empty
    };
    let src_materials: &[String] = if !names.materials.is_empty() {
        &names.materials
    } else if !mesh.material_names.is_empty() {
        &mesh.material_names
    } else {
        &default_mat
    };
    let compacted =
        compact_edit_mesh_with_names(mesh, src_tags, src_labels, src_roles, src_materials);
    let out_faces = compacted.mesh.face_count();
    let out_verts = compacted.mesh.vertex_count();
    (compacted.mesh, compacted.face_map, out_faces, out_verts)
}

/// Compact `mesh` preserving `names` and encode canonical FXEM bytes, returning `(fxem_bytes, face_map)`
/// where `face_map[compacted_face] == original_face_id`.
fn compact_and_encode_fxem(mesh: &EditMesh, names: &FxemNames) -> (Vec<u8>, Vec<u32>, usize, usize) {
    let (compacted_mesh, face_map, out_faces, out_verts) =
        compact_mesh_preserving_names(mesh, names);
    let out_names = FxemNames::from_mesh(&compacted_mesh);
    let bytes = encode_fxem(&compacted_mesh, &out_names);
    (bytes, face_map, out_faces, out_verts)
}

fn map_boolean_error(err: KernelError, budget: f64) -> FxemJobError {
    if err.code == KernelErrorCode::Precondition && err.field == "work-budget" {
        return FxemJobError::work_budget(budget);
    }
    if err.code == KernelErrorCode::Degenerate && err.field == "operand-face" {
        let mut parts = err.reason.split(':');
        let operand = parts
            .next()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let face = parts
            .next()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        return FxemJobError {
            code: "model-degenerate",
            message: "every operand face can be triangulated in its best-fit plane".to_string(),
            detail_json: format!("{{\"operand\":{operand},\"face\":{face}}}"),
            hint: Some(
                "the face overlaps itself; split or rebuild it before the boolean".to_string(),
            ),
        };
    }
    FxemJobError::from_kernel(err)
}

// =========================================================================
// 1. Boolean FXEM Job (`boolean-ts.ts`)
// =========================================================================

#[derive(Debug, Clone)]
pub struct BooleanFxemProvenance {
    pub operand: Vec<u8>,
    pub face: Vec<i32>,
    pub triangle: Vec<i32>,
}

#[derive(Clone)]
pub struct BooleanMeshJobOutput {
    pub status: &'static str,
    pub outputs: Vec<EditMesh>,
    pub provenance: Vec<BooleanFxemProvenance>,
    pub work_spent: f64,
    pub metadata_json: String,
}

#[derive(Debug, Clone)]
pub struct BooleanFxemJobOutput {
    pub status: &'static str,
    pub outputs: Vec<Vec<u8>>,
    pub provenance: Vec<BooleanFxemProvenance>,
    pub work_spent: f64,
    pub metadata_json: String,
}

/// Direct `EditMesh`-in / `EditMesh`-out `boolean` job (`union`, `difference`, `intersection`, `split`).
pub fn run_boolean_mesh_job(
    target: &EditMesh,
    operand: &EditMesh,
    op: BooleanJobOp,
    tolerance: f64,
    work_budget: f64,
) -> Result<BooleanMeshJobOutput, FxemJobError> {
    if !tolerance.is_finite() || tolerance <= 0.0 {
        return Err(FxemJobError::invalid_arg(
            "tolerance is a positive number",
            format!("{{\"tolerance\":{}}}", json_f64(tolerance)),
            None,
        ));
    }
    let rep = run_boolean_job(target, operand, op, tolerance, work_budget)
        .map_err(|e| map_boolean_error(e, work_budget))?;

    let mut outputs = Vec::with_capacity(rep.outputs.len());
    let mut provenance = Vec::with_capacity(rep.outputs.len());
    let mut metric_entries = vec![
        format!("\"inputTriangles\":{}", rep.input_triangles),
        format!("\"toolComponents\":{}", rep.tool_components),
    ];
    let mut loc_entries = Vec::new();
    let mut broken = false;

    let prefixes: &[&str] = if rep.outputs.len() == 1 {
        &[""]
    } else {
        &["difference.", "intersection."]
    };

    for (k, out_m) in rep.outputs.into_iter().enumerate() {
        if out_m.metrics.open_edges > 0 || out_m.metrics.non_manifold > 0 {
            broken = true;
        }
        let live = out_m.mesh.faces();
        let mut face_to_live = vec![usize::MAX; out_m.mesh.face_high_water as usize];
        for (i, &f) in live.iter().enumerate() {
            face_to_live[f as usize] = i;
        }
        let (compacted_mesh, face_map, out_faces, _) =
            compact_mesh_preserving_names(&out_m.mesh, &FxemNames::from_mesh(&out_m.mesh));
        let mut prov_op = vec![0u8; out_faces];
        let mut prov_face = vec![0i32; out_faces];
        let mut prov_tri = vec![0i32; out_faces];
        for (g, &orig_u) in face_map.iter().enumerate() {
            let orig = orig_u as usize;
            if orig < face_to_live.len() {
                let li = face_to_live[orig];
                if li < out_m.provenance.len() {
                    let (op_i, f_i, t_i) = out_m.provenance[li];
                    prov_op[g] = op_i;
                    prov_face[g] = f_i;
                    prov_tri[g] = t_i;
                }
            }
        }
        outputs.push(compacted_mesh);
        provenance.push(BooleanFxemProvenance {
            operand: prov_op,
            face: prov_face,
            triangle: prov_tri,
        });

        let p = prefixes.get(k).copied().unwrap_or("");
        let m = &out_m.metrics;
        metric_entries.push(format!("\"{p}treeNodes\":{}", m.tree_nodes));
        metric_entries.push(format!("\"{p}fragments\":{}", m.fragments));
        metric_entries.push(format!("\"{p}faces\":{}", m.faces));
        metric_entries.push(format!("\"{p}welded\":{}", m.welded));
        metric_entries.push(format!("\"{p}slivers\":{}", m.slivers));
        metric_entries.push(format!("\"{p}collapsed\":{}", m.collapsed));
        metric_entries.push(format!("\"{p}tJunctions\":{}", m.t_junctions));
        metric_entries.push(format!("\"{p}nonManifold\":{}", m.non_manifold));
        metric_entries.push(format!("\"{p}openEdges\":{}", m.open_edges));
        metric_entries.push(format!("\"{p}attempts\":{}", m.attempts));

        for loc in out_m.locations {
            if loc_entries.len() >= BOOLEAN_MAX_LOCATIONS {
                break;
            }
            let reason = if loc.reason == 0 {
                "open-edge"
            } else {
                "non-manifold-edge"
            };
            loc_entries.push(format!(
                "{{\"reason\":{},\"position\":{},\"detail\":{{\"output\":{}}}}}",
                json_escape(reason),
                json_vec3(loc.position),
                loc.output
            ));
        }
    }

    let status = if broken { "partial" } else { "ok" };
    let metadata_json = format!(
        "{{\"status\":{},\"workSpent\":{},\"metrics\":{{{}}},\"locations\":[{}]}}",
        json_escape(status),
        json_f64(rep.work_spent),
        metric_entries.join(","),
        loc_entries.join(",")
    );

    Ok(BooleanMeshJobOutput {
        status,
        outputs,
        provenance,
        work_spent: rep.work_spent,
        metadata_json,
    })
}

/// Direct FXEM-in / FXEM-out `boolean` job (`union`, `difference`, `intersection`, `split`).
pub fn run_boolean_fxem_job(
    fxem_a: &[u8],
    fxem_b: &[u8],
    op: BooleanJobOp,
    tolerance: f64,
    work_budget: f64,
) -> Result<BooleanFxemJobOutput, FxemJobError> {
    if !tolerance.is_finite() || tolerance <= 0.0 {
        return Err(FxemJobError::invalid_arg(
            "tolerance is a positive number",
            format!("{{\"tolerance\":{}}}", json_f64(tolerance)),
            None,
        ));
    }
    let mesh_a = decode_fxem(fxem_a)?;
    let mesh_b = decode_fxem(fxem_b)?;
    let out = run_boolean_mesh_job(&mesh_a, &mesh_b, op, tolerance, work_budget)?;
    let outputs = out
        .outputs
        .iter()
        .map(|m| encode_fxem(m, &FxemNames::from_mesh(m)))
        .collect();
    Ok(BooleanFxemJobOutput {
        status: out.status,
        outputs,
        provenance: out.provenance,
        work_spent: out.work_spent,
        metadata_json: out.metadata_json,
    })
}

/// Direct `EditMesh` cavity fault check matching `boolean-ts.ts:cavityFault`.
pub fn cavity_fault_mesh(
    mesh: &EditMesh,
    eps: f64,
    work_budget: f64,
) -> Result<Option<CavityFault>, FxemJobError> {
    cavity_fault(mesh, eps, work_budget).map_err(|e| map_boolean_error(e, work_budget))
}

/// Direct FXEM-in cavity fault check matching `boolean-ts.ts:cavityFault`.
pub fn cavity_fault_fxem(
    fxem_bytes: &[u8],
    eps: f64,
    work_budget: f64,
) -> Result<Option<CavityFault>, FxemJobError> {
    let mesh = decode_fxem(fxem_bytes)?;
    cavity_fault_mesh(&mesh, eps, work_budget)
}

// =========================================================================
// 2. Remesh FXEM Job (`remesh-ts.ts`)
// =========================================================================

#[derive(Clone)]
pub struct RemeshMeshJobOutput {
    pub status: &'static str,
    pub output: EditMesh,
    pub face_provenance: Vec<i32>,
    pub work_spent: f64,
    pub metadata_json: String,
}

#[derive(Debug, Clone)]
pub struct RemeshFxemJobOutput {
    pub status: &'static str,
    pub output: Vec<u8>,
    pub face_provenance: Vec<i32>,
    pub work_spent: f64,
    pub metadata_json: String,
}

/// Direct `EditMesh`-in / `EditMesh`-out `remesh` job (`simplify`, `isotropic`, `tiling`).
pub fn run_remesh_mesh_job(
    mesh: &EditMesh,
    params: &RemeshJobParams,
    work_budget: f64,
) -> Result<RemeshMeshJobOutput, FxemJobError> {
    let names = FxemNames::from_mesh(mesh);
    let rep = run_remesh_job(mesh, params, work_budget).map_err(|e| {
        if e.code == KernelErrorCode::Precondition && e.field == "work-budget" {
            FxemJobError::work_budget(work_budget)
        } else {
            FxemJobError::from_kernel(e)
        }
    })?;

    let live = rep.mesh.faces();
    let mut face_to_live = vec![usize::MAX; rep.mesh.face_high_water as usize];
    for (i, &f) in live.iter().enumerate() {
        face_to_live[f as usize] = i;
    }
    let (compacted_mesh, face_map, out_faces, _) = compact_mesh_preserving_names(&rep.mesh, &names);
    let mut face_provenance = vec![-1i32; out_faces];
    for (g, &orig_u) in face_map.iter().enumerate() {
        let orig = orig_u as usize;
        if orig < face_to_live.len() {
            let li = face_to_live[orig];
            if li < rep.provenance.len() {
                face_provenance[g] = rep.provenance[li];
            }
        }
    }

    let status = if rep.locations.is_empty() { "ok" } else { "partial" };
    let m = &rep.metrics;
    let mut metric_entries = vec![
        format!("\"trianglesBefore\":{}", m.triangles_before),
        format!("\"trianglesAfter\":{}", m.triangles_after),
        format!("\"hausdorff\":{}", json_f64(m.hausdorff)),
        format!("\"hausdorffMean\":{}", json_f64(m.hausdorff_mean)),
        format!("\"hausdorffRelative\":{}", json_f64(m.hausdorff_relative)),
    ];
    let push_opt_u = |entries: &mut Vec<String>, key: &str, val: Option<usize>| {
        if let Some(v) = val {
            entries.push(format!("\"{key}\":{v}"));
        }
    };
    let push_opt_f = |entries: &mut Vec<String>, key: &str, val: Option<f64>| {
        if let Some(v) = val {
            entries.push(format!("\"{key}\":{}", json_f64(v)));
        }
    };
    push_opt_u(&mut metric_entries, "collapses", m.collapses);
    push_opt_u(&mut metric_entries, "blockedCollapses", m.blocked_collapses);
    push_opt_u(&mut metric_entries, "clearanceBlocked", m.clearance_blocked);
    push_opt_f(&mut metric_entries, "lastCollapseError", m.last_collapse_error);
    if let Some(stopped) = m.stopped_by_max_error {
        metric_entries.push(format!(
            "\"stoppedByMaxError\":{}",
            if stopped { 1 } else { 0 }
        ));
    }
    push_opt_u(&mut metric_entries, "splits", m.splits);
    push_opt_u(&mut metric_entries, "flips", m.flips);
    push_opt_u(&mut metric_entries, "iterations", m.iterations);
    push_opt_u(
        &mut metric_entries,
        "normalFlipsPrevented",
        m.normal_flips_prevented,
    );
    push_opt_u(&mut metric_entries, "passes", m.passes);
    push_opt_u(&mut metric_entries, "prevented", m.prevented);
    push_opt_u(&mut metric_entries, "fieldConstrained", m.field_constrained);
    push_opt_f(&mut metric_entries, "fieldRoughness", m.field_roughness);
    push_opt_f(&mut metric_entries, "volumeBefore", m.volume_before);
    push_opt_f(&mut metric_entries, "volumeAfter", m.volume_after);
    push_opt_f(&mut metric_entries, "volumeChange", m.volume_change);
    push_opt_f(&mut metric_entries, "edgeLengthMean", m.edge_length_mean);
    push_opt_f(&mut metric_entries, "edgeLengthMin", m.edge_length_min);
    push_opt_f(&mut metric_entries, "edgeLengthMax", m.edge_length_max);
    push_opt_f(&mut metric_entries, "edgesInRange", m.edges_in_range);

    let loc_entries: Vec<String> = rep
        .locations
        .iter()
        .map(|&p| format!("{{\"reason\":\"non-manifold-edge\",\"position\":{}}}", json_vec3(p)))
        .collect();
    let metadata_json = format!(
        "{{\"status\":{},\"workSpent\":{},\"metrics\":{{{}}},\"locations\":[{}]}}",
        json_escape(status),
        json_f64(rep.work_spent),
        metric_entries.join(","),
        loc_entries.join(",")
    );

    Ok(RemeshMeshJobOutput {
        status,
        output: compacted_mesh,
        face_provenance,
        work_spent: rep.work_spent,
        metadata_json,
    })
}

/// Direct FXEM-in / FXEM-out `remesh` job (`simplify`, `isotropic`, `tiling`).
pub fn run_remesh_fxem_job(
    fxem_bytes: &[u8],
    params: &RemeshJobParams,
    work_budget: f64,
) -> Result<RemeshFxemJobOutput, FxemJobError> {
    let mesh = decode_fxem(fxem_bytes)?;
    let out = run_remesh_mesh_job(&mesh, params, work_budget)?;
    let fxem_out = encode_fxem(&out.output, &FxemNames::from_mesh(&out.output));
    Ok(RemeshFxemJobOutput {
        status: out.status,
        output: fxem_out,
        face_provenance: out.face_provenance,
        work_spent: out.work_spent,
        metadata_json: out.metadata_json,
    })
}

// =========================================================================
// 3. Subdivide FXEM Job (`subdivide-ts.ts`)
// =========================================================================

#[derive(Debug, Clone)]
pub struct SubdivideFxemJobParams {
    /// `None` means `'all'`; `Some(indices)` holds 0-based indices into input `mesh.faces()`.
    pub faces: Option<Vec<i32>>,
    pub levels: u32,
    pub scheme: SubdivisionScheme,
    pub boundary: SubdivisionBoundary,
    pub crease_sharpness: Option<f64>,
    pub tolerance: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct SubdivideFxemJobOutput {
    pub output: Vec<u8>,
    pub face_provenance: Vec<i32>,
    pub work_spent: f64,
    pub metadata_json: String,
}

fn subdivided_face_count(corners: usize, untouched: usize, levels: u32) -> f64 {
    let mut faces = corners as f64;
    for _ in 1..levels {
        faces *= 4.0;
        if !faces.is_finite() {
            return f64::INFINITY;
        }
    }
    faces + (untouched as f64)
}

/// Direct FXEM-in / FXEM-out `subdivide` job matching `subdivide-ts.ts`.
pub fn run_subdivide_fxem_job(
    fxem_bytes: &[u8],
    params: &SubdivideFxemJobParams,
    work_budget: f64,
) -> Result<SubdivideFxemJobOutput, FxemJobError> {
    let (mut mesh, names) = decode_fxem_with_names(fxem_bytes)?;
    let input_faces = mesh.faces();
    let selected_ids: Vec<i32> = match &params.faces {
        None => input_faces.clone(),
        Some(indices) => {
            let mut out = Vec::with_capacity(indices.len());
            for &idx in indices {
                if idx < 0 || (idx as usize) >= input_faces.len() {
                    return Err(FxemJobError::invalid_arg(
                        "face index in range",
                        format!("{{\"face\":{idx},\"count\":{}}}", input_faces.len()),
                        None,
                    ));
                }
                out.push(input_faces[idx as usize]);
            }
            out
        }
    };

    let mut corners = 0usize;
    for &f in &selected_ids {
        corners += mesh.f_len[f as usize].max(0) as usize;
    }
    let untouched = input_faces.len().saturating_sub(selected_ids.len());
    let estimate = subdivided_face_count(corners, untouched, params.levels);
    let work_spent = estimate * 4.0;
    if work_spent > work_budget {
        return Err(FxemJobError::work_budget(work_budget));
    }

    let rep = subdivide_report(
        &mut mesh,
        &selected_ids,
        params.levels,
        params.scheme,
        params.boundary,
        params.crease_sharpness.unwrap_or(f64::INFINITY),
        usize::MAX,
        params.tolerance.unwrap_or(1e-6),
    )
    .map_err(FxemJobError::from_kernel)?;

    let out_faces_list = mesh.faces();
    let mut face_to_live = vec![usize::MAX; mesh.face_high_water as usize];
    for (i, &f) in out_faces_list.iter().enumerate() {
        face_to_live[f as usize] = i;
    }
    let (fxem_out, face_map, out_faces, out_verts) = compact_and_encode_fxem(&mesh, &names);
    let mut face_provenance = vec![NONE; out_faces];
    for (g, &orig_u) in face_map.iter().enumerate() {
        let orig = orig_u as usize;
        if orig < face_to_live.len() {
            let li = face_to_live[orig];
            if li < rep.origin.len() {
                face_provenance[g] = rep.origin[li];
            }
        }
    }

    let metadata_json = format!(
        "{{\"status\":\"ok\",\"workSpent\":{},\"metrics\":{{\"inputFaces\":{},\"refinedFaces\":{},\"outputFaces\":{},\"outputVertices\":{}}},\"locations\":[]}}",
        json_f64(work_spent),
        input_faces.len(),
        selected_ids.len(),
        out_faces,
        out_verts
    );

    Ok(SubdivideFxemJobOutput {
        output: fxem_out,
        face_provenance,
        work_spent,
        metadata_json,
    })
}

// =========================================================================
// 4. Skin Bind FXEM Job (`skin-ts.ts`)
// =========================================================================

#[derive(Debug, Clone)]
pub struct SkinBindFxemJobParams {
    pub bones: Vec<SkinBone>,
    /// Flat `[vertex, bone, ...]` pairs.
    pub pins: Vec<i32>,
    pub resolution: i32,
    pub stiffness: f64,
    pub smoothing: i32,
    pub smoothing_strength: f64,
    pub max_influences: i32,
    pub prune: f64,
}

#[derive(Debug, Clone)]
pub struct SkinBindFxemJobOutput {
    pub status: &'static str,
    /// Little-endian `u16` bone indices (`SKIN_INFLUENCES` per vertex in FXEM vertex order).
    pub joints_bytes: Vec<u8>,
    /// Little-endian `f32` weights (`SKIN_INFLUENCES` per vertex in FXEM vertex order).
    pub weights_bytes: Vec<u8>,
    pub work_spent: f64,
    pub metadata_json: String,
}

fn validate_skin_params(
    p: &SkinBindFxemJobParams,
    vertex_count: usize,
) -> Result<Vec<(usize, usize)>, FxemJobError> {
    if p.bones.is_empty() || p.bones.len() > 0xffff {
        return Err(FxemJobError::invalid_arg(
            "one to 65535 bones",
            format!("{{\"bones\":{}}}", p.bones.len()),
            None,
        ));
    }
    for (b, bone) in p.bones.iter().enumerate() {
        let root_ok = bone.root.iter().all(|c| c.is_finite());
        let tips_ok = bone.tips.iter().all(|t| t.iter().all(|c| c.is_finite()));
        if !root_ok || !tips_ok {
            return Err(FxemJobError::invalid_arg(
                "bone roots and tips are finite [x, y, z]",
                format!("{{\"bone\":{b}}}"),
                None,
            ));
        }
    }
    if p.resolution < 4 || p.resolution > 256 {
        return Err(FxemJobError::invalid_arg(
            "resolution is an integer in [4, 256]",
            format!("{{\"resolution\":{}}}", p.resolution),
            None,
        ));
    }
    if !p.stiffness.is_finite() || p.stiffness < 0.0 || p.stiffness > 1.0 {
        return Err(FxemJobError::invalid_arg(
            "stiffness in [0, 1]",
            format!("{{\"stiffness\":{}}}", json_f64(p.stiffness)),
            None,
        ));
    }
    if p.smoothing < 0 || p.smoothing > 1000 {
        return Err(FxemJobError::invalid_arg(
            "smoothing is an iteration count in [0, 1000]",
            format!("{{\"smoothing\":{}}}", p.smoothing),
            None,
        ));
    }
    if !p.smoothing_strength.is_finite()
        || p.smoothing_strength <= 0.0
        || p.smoothing_strength > 1.0
    {
        return Err(FxemJobError::invalid_arg(
            "smoothingStrength in (0, 1]",
            format!(
                "{{\"smoothingStrength\":{}}}",
                json_f64(p.smoothing_strength)
            ),
            None,
        ));
    }
    if p.max_influences < 1 || (p.max_influences as usize) > SKIN_INFLUENCES {
        return Err(FxemJobError::invalid_arg(
            format!("maxInfluences is an integer in [1, {SKIN_INFLUENCES}]"),
            format!("{{\"maxInfluences\":{}}}", p.max_influences),
            None,
        ));
    }
    if !p.prune.is_finite() || p.prune < 0.0 || p.prune >= 0.5 {
        return Err(FxemJobError::invalid_arg(
            "prune in [0, 0.5)",
            format!("{{\"prune\":{}}}", json_f64(p.prune)),
            None,
        ));
    }
    if p.pins.len() % 2 != 0 {
        return Err(FxemJobError::invalid_arg(
            "pins are [vertex, bone] pairs",
            "{}".to_string(),
            None,
        ));
    }
    let mut validated = Vec::with_capacity(p.pins.len() / 2);
    for (idx, pair) in p.pins.chunks_exact(2).enumerate() {
        let v = pair[0];
        let b = pair[1];
        if v < 0
            || (v as usize) >= vertex_count
            || b < 0
            || (b as usize) >= p.bones.len()
        {
            return Err(FxemJobError::invalid_arg(
                "pins name input vertices and bones",
                format!("{{\"pin\":{idx},\"vertex\":{v},\"bone\":{b}}}"),
                None,
            ));
        }
        validated.push((v as usize, b as usize));
    }
    Ok(validated)
}

/// Direct FXEM-in `skin.bind` job returning raw `u16` joint & `f32` weight byte buffers
/// matching `skin-ts.ts`.
pub fn run_skin_bind_fxem_job(
    fxem_bytes: &[u8],
    params: &SkinBindFxemJobParams,
    work_budget: f64,
) -> Result<SkinBindFxemJobOutput, FxemJobError> {
    let mesh = decode_fxem(fxem_bytes)?;
    let vertex_count = mesh.vertex_count();
    let pins = validate_skin_params(params, vertex_count)?;
    if vertex_count == 0 || mesh.face_count() == 0 {
        return Err(FxemJobError {
            code: "model-degenerate",
            message: "the skinned region has faces".to_string(),
            detail_json: "{}".to_string(),
            hint: None,
        });
    }

    let pre_work = (vertex_count as f64) * (params.bones.len() as f64);
    if pre_work > work_budget {
        return Err(FxemJobError::work_budget(work_budget));
    }
    let remaining = (work_budget - pre_work).max(0.0);

    let rep = bind_skin_geodesic_report(
        &mesh,
        &params.bones,
        &pins,
        &SkinBindParams {
            resolution: params.resolution as usize,
            stiffness: params.stiffness,
            smoothing: params.smoothing as usize,
            smoothing_strength: params.smoothing_strength,
            max_influences: params.max_influences as usize,
            prune: params.prune,
            work_budget: remaining,
        },
    )
    .map_err(|e| {
        if e.code == KernelErrorCode::Precondition && e.field == "work-budget" {
            FxemJobError::work_budget(work_budget)
        } else {
            FxemJobError::from_kernel(e)
        }
    })?;

    let mut joints_bytes = Vec::with_capacity(rep.joints.len() * 2);
    for &j in &rep.joints {
        joints_bytes.extend_from_slice(&j.to_le_bytes());
    }
    let mut weights_bytes = Vec::with_capacity(rep.weights.len() * 4);
    for &w in &rep.weights {
        weights_bytes.extend_from_slice(&w.to_le_bytes());
    }

    let status = if rep.unreached > 0 { "partial" } else { "ok" };
    let loc_entries: Vec<String> = rep
        .unreached_verts
        .iter()
        .zip(rep.unreached_pos.iter())
        .take(SKIN_MAX_LOCATIONS)
        .map(|(&v, &pos)| {
            format!(
                "{{\"reason\":\"unreached\",\"position\":{},\"detail\":{{\"vertex\":{v}}}}}",
                json_vec3(pos)
            )
        })
        .collect();

    let metadata_json = format!(
        "{{\"status\":{},\"workSpent\":{},\"metrics\":{{\"vertices\":{},\"bones\":{},\"cells\":{},\"domainCells\":{},\"cellSize\":{},\"unreached\":{},\"meanInfluences\":{},\"maxInfluences\":{},\"pruned\":{}}},\"locations\":[{}]}}",
        json_escape(status),
        json_f64(pre_work),
        rep.vertex_count,
        params.bones.len(),
        rep.cells,
        rep.domain_cells,
        json_f64(rep.cell_size),
        rep.unreached,
        json_f64(rep.mean_influences),
        rep.max_influences,
        rep.pruned,
        loc_entries.join(",")
    );

    Ok(SkinBindFxemJobOutput {
        status,
        joints_bytes,
        weights_bytes,
        work_spent: pre_work,
        metadata_json,
    })
}

// =========================================================================
// 5. Voxel FXEM Job (`voxel-ts.ts`)
// =========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum VoxelFxemOp {
    Sdf = 0,
    Mesh = 1,
    Union = 2,
    Offset = 3,
    FillHoles = 4,
}

impl VoxelFxemOp {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Sdf),
            1 => Some(Self::Mesh),
            2 => Some(Self::Union),
            3 => Some(Self::Offset),
            4 => Some(Self::FillHoles),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct VoxelFxemJobParams {
    pub operation: VoxelFxemOp,
    /// `None` means `'all'` faces.
    pub faces: Option<Vec<i32>>,
    pub voxel_size: f64,
    pub band: u32,
    pub sign: VoxelSign,
    pub radius: f64,
    pub distance: f64,
    pub iso: f64,
    pub smooth: usize,
    pub sharp: bool,
}

#[derive(Clone)]
pub enum VoxelMeshJobOutputKind {
    /// SDF grid produced by `VoxelFxemOp::Sdf`.
    Sdf(SdfGrid),
    /// Compacted output `EditMesh` + face provenance produced by `Mesh`, `Union`, `Offset`, `FillHoles`.
    Mesh {
        mesh: EditMesh,
        face_provenance: Vec<i32>,
    },
}

#[derive(Clone)]
pub struct VoxelMeshJobResult {
    pub output: VoxelMeshJobOutputKind,
    pub work_spent: f64,
    pub metadata_json: String,
}

#[derive(Debug, Clone)]
pub struct VoxelFxemJobOutput {
    /// Canonical FXEM bytes (for `Mesh`, `Union`, `Offset`, `FillHoles`) or FXSD v1 bytes (for `Sdf`).
    pub output: Vec<u8>,
    /// Compacted face provenance (`None` for `Sdf`, `Some` for surface-producing ops).
    pub face_provenance: Option<Vec<i32>>,
    pub work_spent: f64,
    pub metadata_json: String,
}

fn map_voxel_error(err: KernelError, voxel_size: f64, budget: f64) -> FxemJobError {
    if err.code == KernelErrorCode::Precondition && err.field == "work-budget-dims" {
        let mut nums = err.reason.split(',').filter_map(|s| s.parse::<u64>().ok());
        let dx = nums.next().unwrap_or(0);
        let dy = nums.next().unwrap_or(0);
        let dz = nums.next().unwrap_or(0);
        let samples = nums.next().unwrap_or(0);
        return FxemJobError {
            code: "model-work-budget",
            message: format!("the voxel grid stays within {MAX_SDF_SAMPLES} samples"),
            detail_json: format!(
                "{{\"dims\":[{dx},{dy},{dz}],\"voxelSize\":{},\"samples\":{samples}}}",
                json_f64(voxel_size)
            ),
            hint: Some(
                "raise voxelSize (the sample count grows with its inverse cube) or voxelize fewer faces"
                    .to_string(),
            ),
        };
    }
    if err.code == KernelErrorCode::Precondition && err.field == "work-budget" {
        return FxemJobError::work_budget(budget);
    }
    FxemJobError::from_kernel(err)
}

fn decode_sdf_grid(bytes: &[u8]) -> Result<SdfGrid, FxemJobError> {
    SdfGrid::decode(bytes).map_err(|e| FxemJobError {
        code: "model-precondition",
        message: format!("a valid FXSD v1 grid ({})", e.reason),
        detail_json: "{}".to_string(),
        hint: None,
    })
}

fn pack_voxel_surface_mesh(
    mesh: &EditMesh,
    source_faces: &[i32],
    source_mesh: Option<&EditMesh>,
    source_face_bound: usize,
) -> (EditMesh, Vec<i32>, usize, usize) {
    let (compacted_mesh, face_map, out_faces, out_verts) =
        compact_mesh_preserving_names(mesh, &FxemNames::from_mesh(mesh));
    let mut provenance = vec![-1i32; out_faces];
    for (g, &orig_u) in face_map.iter().enumerate() {
        let s = source_faces.get(orig_u as usize).copied().unwrap_or(-1);
        let valid = if let Some(src) = source_mesh {
            s >= 0 && src.is_face_alive(s)
        } else {
            s >= 0 && (s as usize) < source_face_bound
        };
        if valid {
            provenance[g] = s;
        }
    }
    (compacted_mesh, provenance, out_faces, out_verts)
}

/// Direct `SdfGrid` (+ optional Hermite `&EditMesh`) -> `EditMesh` surface extraction (`VoxelFxemOp::Mesh`).
pub fn run_voxel_sdf_grid_to_mesh_job(
    grid: &SdfGrid,
    source_mesh: Option<&EditMesh>,
    params: &VoxelFxemJobParams,
    work_budget: f64,
) -> Result<VoxelMeshJobResult, FxemJobError> {
    let source_faces_owned = if params.sharp && params.iso == 0.0 {
        source_mesh.map(|m| (m, m.faces()))
    } else {
        None
    };
    let hermite = source_faces_owned
        .as_ref()
        .map(|(m, fs)| (*m, fs.as_slice()));
    let surf_rep = surface_nets_full(
        grid,
        hermite,
        &VoxelSurfaceOptions {
            iso: params.iso,
            smooth: params.smooth,
            sharp: params.sharp,
            work_budget,
        },
        Attribution::default(),
    )
    .map_err(|e| map_voxel_error(e, grid.voxel_size, work_budget))?;
    if surf_rep.work_spent > work_budget {
        return Err(FxemJobError::work_budget(work_budget));
    }

    let mut sources = 0usize;
    for &s in &grid.nearest {
        if s >= 0 && (s as usize + 1) > sources {
            sources = s as usize + 1;
        }
    }
    let (compacted_mesh, provenance, out_faces, out_verts) =
        pack_voxel_surface_mesh(&surf_rep.mesh, &surf_rep.source_faces, None, sources);
    let metadata_json = format!(
        "{{\"status\":\"ok\",\"workSpent\":{},\"metrics\":{{\"samples\":{},\"faces\":{},\"vertices\":{},\"features\":{},\"volume\":{}}},\"locations\":[]}}",
        json_f64(surf_rep.work_spent),
        grid.values.len(),
        out_faces,
        out_verts,
        surf_rep.features,
        json_f64(surf_rep.volume)
    );
    Ok(VoxelMeshJobResult {
        output: VoxelMeshJobOutputKind::Mesh {
            mesh: compacted_mesh,
            face_provenance: provenance,
        },
        work_spent: surf_rep.work_spent,
        metadata_json,
    })
}

/// Direct FXSD v1 bytes (+ optional Hermite `&EditMesh`) -> `EditMesh` surface extraction (`VoxelFxemOp::Mesh`).
pub fn run_voxel_sdf_to_mesh_job(
    sdf_bytes: &[u8],
    source_mesh: Option<&EditMesh>,
    params: &VoxelFxemJobParams,
    work_budget: f64,
) -> Result<VoxelMeshJobResult, FxemJobError> {
    let grid = decode_sdf_grid(sdf_bytes)?;
    run_voxel_sdf_grid_to_mesh_job(&grid, source_mesh, params, work_budget)
}

/// Direct `&EditMesh` `voxel` job (`Sdf`, `Union`, `Offset`, `FillHoles`) returning either
/// an `SdfGrid` or a compacted `EditMesh` directly without FXEM round-tripping.
pub fn run_voxel_mesh_job(
    mesh: &EditMesh,
    params: &VoxelFxemJobParams,
    work_budget: f64,
) -> Result<VoxelMeshJobResult, FxemJobError> {
    if params.operation == VoxelFxemOp::Mesh {
        return Err(FxemJobError::invalid_arg(
            "voxel mesh extraction requires an FXSD v1 grid input",
            "{\"operation\":\"mesh\"}".to_string(),
            None,
        ));
    }

    let faces: Vec<i32> = match &params.faces {
        None => mesh.faces(),
        Some(fs) => fs.clone(),
    };
    let margin = match params.operation {
        VoxelFxemOp::Union => params.radius,
        VoxelFxemOp::Offset => params.distance.max(0.0),
        _ => 0.0,
    };
    let mut field_rep = build_voxel_field(
        mesh,
        &faces,
        &VoxelFieldOptions {
            voxel_size: params.voxel_size,
            band: params.band,
            sign: params.sign,
            is_union: params.operation == VoxelFxemOp::Union,
            radius: if params.operation == VoxelFxemOp::Union {
                params.radius
            } else {
                0.0
            },
            margin: margin + params.iso.max(0.0),
            work_budget,
        },
    )
    .map_err(|e| map_voxel_error(e, params.voxel_size, work_budget))?;

    let mut work_spent = field_rep.work_spent;
    if work_spent > work_budget {
        return Err(FxemJobError::work_budget(work_budget));
    }

    let [dim_x, dim_y, dim_z] = field_rep.grid.dims;
    let samples = (dim_x as usize) * (dim_y as usize) * (dim_z as usize);
    if params.operation == VoxelFxemOp::Sdf {
        let compacted = compact_edit_mesh_with_names(mesh, &[], &[], &[], &[]);
        let fhw = mesh.face_high_water.max(0) as usize;
        let mut old_to_canon = vec![NONE; fhw];
        for (canon_f, &orig_f) in compacted.face_map.iter().enumerate() {
            let idx = orig_f as usize;
            if idx < fhw {
                old_to_canon[idx] = canon_f as i32;
            }
        }
        for nearest in &mut field_rep.grid.nearest {
            if *nearest >= 0 {
                *nearest = old_to_canon
                    .get(*nearest as usize)
                    .copied()
                    .unwrap_or(NONE);
            }
        }
        let metadata_json = format!(
            "{{\"status\":\"ok\",\"workSpent\":{},\"metrics\":{{\"samples\":{},\"insideSamples\":{},\"parts\":{},\"dimX\":{},\"dimY\":{},\"dimZ\":{}}},\"locations\":[]}}",
            json_f64(work_spent),
            samples,
            field_rep.inside_samples,
            field_rep.parts,
            dim_x,
            dim_y,
            dim_z
        );
        return Ok(VoxelMeshJobResult {
            output: VoxelMeshJobOutputKind::Sdf(field_rep.grid),
            work_spent,
            metadata_json,
        });
    }

    let iso = params.iso
        + if params.operation == VoxelFxemOp::Offset {
            params.distance
        } else {
            0.0
        };
    let surf_remaining = (work_budget - work_spent).max(0.0);
    let hermite = if params.sharp && iso == 0.0 {
        Some((mesh, faces.as_slice()))
    } else {
        None
    };
    let surf_rep = surface_nets_full(
        &field_rep.grid,
        hermite,
        &VoxelSurfaceOptions {
            iso,
            smooth: params.smooth,
            sharp: params.sharp,
            work_budget: surf_remaining,
        },
        Attribution::default(),
    )
    .map_err(|e| map_voxel_error(e, params.voxel_size, work_budget))?;

    work_spent += surf_rep.work_spent;
    if work_spent > work_budget {
        return Err(FxemJobError::work_budget(work_budget));
    }

    let (compacted_mesh, provenance, out_faces, out_verts) = pack_voxel_surface_mesh(
        &surf_rep.mesh,
        &surf_rep.source_faces,
        Some(mesh),
        mesh.face_high_water.max(0) as usize,
    );
    let metadata_json = format!(
        "{{\"status\":\"ok\",\"workSpent\":{},\"metrics\":{{\"samples\":{},\"insideSamples\":{},\"parts\":{},\"dimX\":{},\"dimY\":{},\"dimZ\":{},\"faces\":{},\"vertices\":{},\"features\":{},\"volume\":{}}},\"locations\":[]}}",
        json_f64(work_spent),
        samples,
        field_rep.inside_samples,
        field_rep.parts,
        dim_x,
        dim_y,
        dim_z,
        out_faces,
        out_verts,
        surf_rep.features,
        json_f64(surf_rep.volume)
    );

    Ok(VoxelMeshJobResult {
        output: VoxelMeshJobOutputKind::Mesh {
            mesh: compacted_mesh,
            face_provenance: provenance,
        },
        work_spent,
        metadata_json,
    })
}

/// Direct FXEM/FXSD-in / FXEM/FXSD-out `voxel` job matching `voxel-ts.ts`.
pub fn run_voxel_fxem_job(
    input_0: &[u8],
    input_1: Option<&[u8]>,
    params: &VoxelFxemJobParams,
    work_budget: f64,
) -> Result<VoxelFxemJobOutput, FxemJobError> {
    let res = if params.operation == VoxelFxemOp::Mesh {
        let grid = decode_sdf_grid(input_0)?;
        let source_mesh = if params.sharp && params.iso == 0.0 {
            match input_1 {
                Some(bytes) if !bytes.is_empty() => Some(decode_fxem(bytes)?),
                _ => None,
            }
        } else {
            None
        };
        run_voxel_sdf_grid_to_mesh_job(&grid, source_mesh.as_ref(), params, work_budget)?
    } else {
        let mesh = decode_fxem(input_0)?;
        run_voxel_mesh_job(&mesh, params, work_budget)?
    };
    let (output, face_provenance) = match res.output {
        VoxelMeshJobOutputKind::Sdf(grid) => (grid.encode(), None),
        VoxelMeshJobOutputKind::Mesh {
            mesh,
            face_provenance,
        } => (
            encode_fxem(&mesh, &FxemNames::from_mesh(&mesh)),
            Some(face_provenance),
        ),
    };
    Ok(VoxelFxemJobOutput {
        output,
        face_provenance,
        work_spent: res.work_spent,
        metadata_json: res.metadata_json,
    })
}

// =========================================================================
// Unit Tests
// =========================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::append_box;
    use crate::ops::remesh_job::{
        RemeshConstraintLevel, RemeshJobConstraints, RemeshJobOp, RemeshQuadricKind,
    };

    fn box_fxem(size: [f64; 3], segs: [u32; 3], center: [f64; 3]) -> Vec<u8> {
        let mut m = EditMesh::new();
        append_box(&mut m, size, segs, center, Attribution::default()).unwrap();
        encode_fxem(&m, &FxemNames::from_mesh(&m))
    }

    #[test]
    fn boolean_fxem_job_union_and_split_round_trip() {
        let a = box_fxem([1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0]);
        let b = box_fxem([1.0, 1.0, 1.0], [1, 1, 1], [0.5, 0.0, 0.0]);

        let u = run_boolean_fxem_job(&a, &b, BooleanJobOp::Union, 1e-6, 1e8).unwrap();
        assert_eq!(u.status, "ok");
        assert_eq!(u.outputs.len(), 1);
        let u_mesh = decode_fxem(&u.outputs[0]).unwrap();
        assert!(u_mesh.face_count() >= 6);
        assert_eq!(u.provenance[0].face.len(), u_mesh.face_count());
        assert!(u.metadata_json.contains("\"inputTriangles\":"));

        let sp = run_boolean_fxem_job(&a, &b, BooleanJobOp::Split, 1e-6, 1e8).unwrap();
        assert_eq!(sp.status, "ok");
        assert_eq!(sp.outputs.len(), 2);
        assert_eq!(sp.provenance.len(), 2);
        assert!(sp.metadata_json.contains("\"difference.faces\":"));
        assert!(sp.metadata_json.contains("\"intersection.faces\":"));
        for k in 0..2 {
            let m = decode_fxem(&sp.outputs[k]).unwrap();
            assert_eq!(sp.provenance[k].face.len(), m.face_count());
        }

        // Cavity fault check on clean closed box returns None.
        assert!(cavity_fault_fxem(&a, 1e-6, 1e6).unwrap().is_none());

        // Invalid tolerance returns model-invalid-argument.
        let err = run_boolean_fxem_job(&a, &b, BooleanJobOp::Union, 0.0, 1e8).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
    }

    #[test]
    fn remesh_fxem_job_simplify_preserves_names_and_provenance() {
        let mut m = EditMesh::new();
        let faces = append_box(
            &mut m,
            [2.0, 2.0, 2.0],
            [3, 3, 3],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let mat_idx = m.name_index_material("Steel");
        for &f in &faces {
            m.f_material[f as usize] = mat_idx;
        }
        let fxem = encode_fxem(&m, &FxemNames::from_mesh(&m));

        let params = RemeshJobParams {
            operation: RemeshJobOp::Simplify,
            faces: None,
            constraints: RemeshJobConstraints {
                boundary: RemeshConstraintLevel::Slide,
                sharp: RemeshConstraintLevel::Slide,
                seam: RemeshConstraintLevel::Slide,
                material: RemeshConstraintLevel::Slide,
                label: RemeshConstraintLevel::Free,
            },
            quadric: RemeshQuadricKind::Volume,
            target_faces: Some(24),
            max_error: None,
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

        let out = run_remesh_fxem_job(&fxem, &params, 1e8).unwrap();
        assert_eq!(out.status, "ok");
        let (dec, dec_names) = decode_fxem_with_names(&out.output).unwrap();
        assert!(dec.face_count() < m.face_count() * 2);
        assert_eq!(out.face_provenance.len(), dec.face_count());
        assert!(dec_names.materials.iter().any(|s| s == "Steel"));
        assert!(out.metadata_json.contains("\"trianglesBefore\":"));
        assert!(out.metadata_json.contains("\"collapses\":"));
    }

    #[test]
    fn subdivide_fxem_job_catmull_clark_and_provenance_round_trip() {
        let fxem = box_fxem([1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0]);
        let params = SubdivideFxemJobParams {
            faces: None,
            levels: 2,
            scheme: SubdivisionScheme::CatmullClark,
            boundary: SubdivisionBoundary::EdgeAndCorner,
            crease_sharpness: None,
            tolerance: None,
        };
        let out = run_subdivide_fxem_job(&fxem, &params, 1e8).unwrap();
        let dec = decode_fxem(&out.output).unwrap();
        // 6 quads * 4^2 = 96 quads
        assert_eq!(dec.face_count(), 96);
        assert_eq!(out.face_provenance.len(), 96);
        assert!(out.face_provenance.iter().all(|&p| (0..6).contains(&p)));
        assert!(out.metadata_json.contains("\"inputFaces\":6"));
        assert!(out.metadata_json.contains("\"outputFaces\":96"));

        // Work budget exceeded returns model-work-budget.
        let err = run_subdivide_fxem_job(&fxem, &params, 10.0).unwrap_err();
        assert_eq!(err.code, "model-work-budget");
    }

    #[test]
    fn skin_bind_fxem_job_round_trip_and_param_validation() {
        let fxem = box_fxem([1.0, 2.0, 1.0], [2, 4, 2], [0.0, 1.0, 0.0]);
        let dec = decode_fxem(&fxem).unwrap();
        let params = SkinBindFxemJobParams {
            bones: vec![
                SkinBone {
                    root: [0.0, 0.2, 0.0],
                    tips: vec![[0.0, 1.0, 0.0]],
                },
                SkinBone {
                    root: [0.0, 1.0, 0.0],
                    tips: vec![[0.0, 1.8, 0.0]],
                },
            ],
            pins: vec![0, 0],
            resolution: 16,
            stiffness: 0.5,
            smoothing: 2,
            smoothing_strength: 0.5,
            max_influences: 4,
            prune: 0.01,
        };
        let out = run_skin_bind_fxem_job(&fxem, &params, 1e8).unwrap();
        assert_eq!(out.status, "ok");
        assert_eq!(out.joints_bytes.len(), dec.vertex_count() * 4 * 2);
        assert_eq!(out.weights_bytes.len(), dec.vertex_count() * 4 * 4);
        // Verify weights sum to ~1.0 on every vertex.
        for v in 0..dec.vertex_count() {
            let mut sum = 0.0f32;
            for k in 0..4 {
                let off = (v * 4 + k) * 4;
                sum += f32::from_le_bytes(out.weights_bytes[off..off + 4].try_into().unwrap());
            }
            assert!((sum - 1.0).abs() < 1e-4, "vertex {v} weights sum = {sum}");
        }
        assert!(out.metadata_json.contains("\"bones\":2"));

        // Invalid resolution rejected.
        let mut bad = params.clone();
        bad.resolution = 2;
        let err = run_skin_bind_fxem_job(&fxem, &bad, 1e8).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
    }

    #[test]
    fn voxel_fxem_job_sdf_mesh_and_fill_holes_round_trip() {
        let fxem = box_fxem([1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0]);
        let sdf_params = VoxelFxemJobParams {
            operation: VoxelFxemOp::Sdf,
            faces: None,
            voxel_size: 0.2,
            band: 2,
            sign: VoxelSign::Winding,
            radius: 0.0,
            distance: 0.0,
            iso: 0.0,
            smooth: 0,
            sharp: false,
        };
        let sdf_out = run_voxel_fxem_job(&fxem, None, &sdf_params, 1e8).unwrap();
        assert!(sdf_out.face_provenance.is_none());
        assert!(sdf_out.metadata_json.contains("\"insideSamples\":"));

        // Mesh extraction from FXSD bytes (with sharp Hermite source FXEM).
        let mesh_params = VoxelFxemJobParams {
            operation: VoxelFxemOp::Mesh,
            sharp: true,
            ..sdf_params.clone()
        };
        let mesh_out =
            run_voxel_fxem_job(&sdf_out.output, Some(&fxem), &mesh_params, 1e8).unwrap();
        let dec = decode_fxem(&mesh_out.output).unwrap();
        assert!(dec.face_count() > 0);
        assert_eq!(mesh_out.face_provenance.as_ref().unwrap().len(), dec.face_count());
        assert!(mesh_out.metadata_json.contains("\"volume\":"));

        // Direct offset FXEM -> FXEM.
        let off_params = VoxelFxemJobParams {
            operation: VoxelFxemOp::Offset,
            distance: 0.1,
            ..sdf_params
        };
        let off_out = run_voxel_fxem_job(&fxem, None, &off_params, 1e8).unwrap();
        let off_dec = decode_fxem(&off_out.output).unwrap();
        assert!(off_dec.face_count() > 0);
        assert_eq!(off_out.face_provenance.as_ref().unwrap().len(), off_dec.face_count());
    }

    #[test]
    fn mesh_jobs_match_fxem_jobs_for_boolean_remesh_and_voxel() {
        let mut ma = EditMesh::new();
        append_box(
            &mut ma,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let mut mb = EditMesh::new();
        append_box(
            &mut mb,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.5, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let fa = encode_fxem(&ma, &FxemNames::from_mesh(&ma));
        let fb = encode_fxem(&mb, &FxemNames::from_mesh(&mb));

        let bm = run_boolean_mesh_job(&ma, &mb, BooleanJobOp::Split, 1e-6, 1e8).unwrap();
        let bf = run_boolean_fxem_job(&fa, &fb, BooleanJobOp::Split, 1e-6, 1e8).unwrap();
        assert_eq!(bm.status, bf.status);
        assert_eq!(bm.metadata_json, bf.metadata_json);
        assert_eq!(bm.outputs.len(), 2);
        for k in 0..2 {
            let enc = encode_fxem(&bm.outputs[k], &FxemNames::from_mesh(&bm.outputs[k]));
            assert_eq!(enc, bf.outputs[k]);
            assert_eq!(bm.provenance[k].face.len(), bf.provenance[k].face.len());
            assert_eq!(bm.provenance[k].operand, bf.provenance[k].operand);
        }
        // When input meshes have the same face order as FXEM, provenance face IDs match identically.
        let ma_canon = decode_fxem(&fa).unwrap();
        let mb_canon = decode_fxem(&fb).unwrap();
        let bm_canon =
            run_boolean_mesh_job(&ma_canon, &mb_canon, BooleanJobOp::Split, 1e-6, 1e8).unwrap();
        for k in 0..2 {
            assert_eq!(bm_canon.provenance[k].face, bf.provenance[k].face);
            assert_eq!(bm_canon.provenance[k].triangle, bf.provenance[k].triangle);
        }
        assert_eq!(
            cavity_fault_mesh(&ma, 1e-6, 1e6).unwrap().is_none(),
            cavity_fault_fxem(&fa, 1e-6, 1e6).unwrap().is_none()
        );

        let mut mr = EditMesh::new();
        let rfaces = append_box(
            &mut mr,
            [2.0, 2.0, 2.0],
            [3, 3, 3],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let mat_idx = mr.name_index_material("Alloy");
        for &f in &rfaces {
            mr.f_material[f as usize] = mat_idx;
        }
        let fr = encode_fxem(&mr, &FxemNames::from_mesh(&mr));
        let rparams = RemeshJobParams {
            operation: RemeshJobOp::Simplify,
            faces: None,
            constraints: RemeshJobConstraints {
                boundary: RemeshConstraintLevel::Slide,
                sharp: RemeshConstraintLevel::Slide,
                seam: RemeshConstraintLevel::Slide,
                material: RemeshConstraintLevel::Slide,
                label: RemeshConstraintLevel::Free,
            },
            quadric: RemeshQuadricKind::Volume,
            target_faces: Some(24),
            max_error: None,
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
        let rm = run_remesh_mesh_job(&mr, &rparams, 1e8).unwrap();
        let rf = run_remesh_fxem_job(&fr, &rparams, 1e8).unwrap();
        assert_eq!(rm.status, rf.status);
        assert_eq!(rm.face_provenance.len(), rm.output.face_count());
        assert!(rm.output.material_names.iter().any(|s| s == "Alloy"));
        let mr_canon = decode_fxem(&fr).unwrap();
        let rm_canon = run_remesh_mesh_job(&mr_canon, &rparams, 1e8).unwrap();
        assert_eq!(rm_canon.metadata_json, rf.metadata_json);
        assert_eq!(rm_canon.face_provenance, rf.face_provenance);
        assert_eq!(
            encode_fxem(&rm_canon.output, &FxemNames::from_mesh(&rm_canon.output)),
            rf.output
        );

        let sdf_params = VoxelFxemJobParams {
            operation: VoxelFxemOp::Sdf,
            faces: None,
            voxel_size: 0.25,
            band: 2,
            sign: VoxelSign::Winding,
            radius: 0.0,
            distance: 0.0,
            iso: 0.0,
            smooth: 0,
            sharp: false,
        };
        let vm_sdf = run_voxel_mesh_job(&ma_canon, &sdf_params, 1e8).unwrap();
        let vf_sdf = run_voxel_fxem_job(&fa, None, &sdf_params, 1e8).unwrap();
        assert_eq!(vm_sdf.metadata_json, vf_sdf.metadata_json);
        let sdf_bytes = match vm_sdf.output {
            VoxelMeshJobOutputKind::Sdf(grid) => grid.encode(),
            VoxelMeshJobOutputKind::Mesh { .. } => panic!("expected Sdf output"),
        };
        assert_eq!(sdf_bytes, vf_sdf.output);

        let mesh_params = VoxelFxemJobParams {
            operation: VoxelFxemOp::Mesh,
            sharp: true,
            ..sdf_params.clone()
        };
        let vm_mesh =
            run_voxel_sdf_to_mesh_job(&sdf_bytes, Some(&ma_canon), &mesh_params, 1e8).unwrap();
        let vf_mesh = run_voxel_fxem_job(&sdf_bytes, Some(&fa), &mesh_params, 1e8).unwrap();
        assert_eq!(vm_mesh.metadata_json, vf_mesh.metadata_json);
        match vm_mesh.output {
            VoxelMeshJobOutputKind::Mesh {
                mesh,
                face_provenance,
            } => {
                assert_eq!(
                    encode_fxem(&mesh, &FxemNames::from_mesh(&mesh)),
                    vf_mesh.output
                );
                assert_eq!(face_provenance, vf_mesh.face_provenance.unwrap());
            }
            VoxelMeshJobOutputKind::Sdf(_) => panic!("expected Mesh output"),
        }
    }

    #[test]
    fn voxel_mesh_job_handles_face_arena_holes_for_surface_and_sdf() {
        // Build two boxes and delete the first box so all surviving faces have IDs >= face_count().
        let mut m = EditMesh::new();
        let first_box = append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [-5.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let second_box = append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        for &f in &first_box {
            m.remove_face(f);
        }
        assert_eq!(m.face_count(), 6);
        assert!(second_box.iter().all(|&f| f >= m.face_count() as i32));

        // 1. Surface op preserves live face IDs >= face_count() instead of truncating to -1.
        let off_params = VoxelFxemJobParams {
            operation: VoxelFxemOp::Offset,
            faces: None,
            voxel_size: 0.25,
            band: 2,
            sign: VoxelSign::Winding,
            radius: 0.0,
            distance: 0.1,
            iso: 0.0,
            smooth: 0,
            sharp: false,
        };
        let off_res = run_voxel_mesh_job(&m, &off_params, 1e8).unwrap();
        match off_res.output {
            VoxelMeshJobOutputKind::Mesh {
                mesh: out_mesh,
                face_provenance,
            } => {
                assert!(out_mesh.face_count() > 0);
                assert_eq!(face_provenance.len(), out_mesh.face_count());
                assert!(
                    face_provenance.iter().any(|&p| p >= m.face_count() as i32),
                    "expected provenance to preserve raw live face IDs >= face_count()"
                );
                assert!(
                    face_provenance.iter().all(|&p| p == -1 || m.is_face_alive(p)),
                    "every non-negative provenance ID must be a live face"
                );
            }
            VoxelMeshJobOutputKind::Sdf(_) => panic!("expected Mesh output"),
        }

        // 2. Sdf op remaps grid.nearest to canonical FXEM face indices matching encode_fxem.
        let sdf_params = VoxelFxemJobParams {
            operation: VoxelFxemOp::Sdf,
            distance: 0.0,
            ..off_params
        };
        let fxem = encode_fxem(&m, &FxemNames::from_mesh(&m));
        let mesh_sdf = run_voxel_mesh_job(&m, &sdf_params, 1e8).unwrap();
        let fxem_sdf = run_voxel_fxem_job(&fxem, None, &sdf_params, 1e8).unwrap();
        let grid = match mesh_sdf.output {
            VoxelMeshJobOutputKind::Sdf(g) => g,
            VoxelMeshJobOutputKind::Mesh { .. } => panic!("expected Sdf output"),
        };
        let fxem_grid = SdfGrid::decode(&fxem_sdf.output).unwrap();
        assert_eq!(grid.dims, fxem_grid.dims);
        assert_eq!(grid.nearest.len(), fxem_grid.nearest.len());
        assert!(grid.nearest.iter().all(|&n| n == -1 || (0..6).contains(&n)));
        // Every canonical face (0..6) must be referenced, and non-tie interior samples match FXEM.
        let mut seen_canon = [false; 6];
        let mut matched = 0usize;
        let mut non_empty = 0usize;
        for (&a, &b) in grid.nearest.iter().zip(fxem_grid.nearest.iter()) {
            assert_eq!(a == -1, b == -1);
            if a >= 0 {
                seen_canon[a as usize] = true;
                non_empty += 1;
                if a == b {
                    matched += 1;
                }
            }
        }
        assert!(seen_canon.iter().all(|&s| s), "all 6 canonical faces must appear");
        // Only exact equidistant corner/edge tie voxels can differ in tie-breaking order.
        assert!(
            matched * 10 >= non_empty * 7,
            "expected majority non-tie voxels to match FXEM canonical IDs ({matched}/{non_empty})"
        );
    }
}
