//! Atomic/composite `lowpoly` pipeline in pure Rust:
//! - Legacy `lowpoly_faces` entrypoint (retained for existing Rust/WASM callers)
//! - Full-contract `lowpoly_full` matching `packages/modeling/src/lowpoly.ts` faithfully:
//!   - `roles: 'form'` filtering by part role (`FACE_ROLE_MASK`)
//!   - Closed & positive-volume preconditions with exact error codes/details/hints
//!   - `preserveGroups`: per-tag union & proportional `targetFaces` budgeting
//!   - `union.mode`: `auto` (exact BSP retry + touching-cluster voxel fallback + `LowpolyLost`),
//!     `exact`, `voxel`, `none`
//!   - Sharp dihedral marking (`hardAngle` via `crate::dmath::cos`)
//!   - Full QEM simplify (`remesh_job`), Delaunay tiling cleanup, quad pairing (`cleanup_quads_report`),
//!     two-pass sliver clearing (`cleanup_slivers_report`), and full auto-UV (`chart_full` + `unwrap_full` + `pack_full`)
//!   - Two-sided unsigned & one-sided signed `surface_deviation`
//!   - Quality gates, `LowpolyIssueCode` diagnostics, and verbatim `LowpolyReport` JSON serialization.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

use crate::dmath::{cos, hypot3};
use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::geom::{
    add, cross, dot, face_area, face_centroid, face_normal, faces_volume_about, length, newell,
    normalize, scale, sub, Vec3,
};
use crate::mesh::rewrite::{
    merge_flags, remove_isolated_vertices, rewrite_faces, rewrite_faces_with_parent,
    triangulate_loop, CornerSource, FaceRewrite,
};
use crate::mesh::{
    CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, FACE_FLOAT, FACE_ROLE_MASK,
    FACE_ROLE_SHIFT, NONE,
};
use crate::ops::bevel_full::BevelError;
use crate::ops::boolean::{boolean_op, BooleanOp};
use crate::ops::boolean_job::{cavity_fault, run_boolean_job, BooleanJobOp, CavityFaultKind};
use crate::ops::cleanup::{cleanup_quads, cleanup_quads_report, cleanup_slivers_report};
use crate::ops::intersect::{edge_components, face_contacts, point_triangle_distance, Contact};
use crate::query::export_mesh::compact_edit_mesh;
use crate::ops::primitives::Attribution;
use crate::ops::remesh::{qem_simplify, PreserveConstraints, SimplifyOptions};
use crate::ops::remesh_job::{
    run_remesh_job, RemeshConstraintLevel, RemeshJobConstraints, RemeshJobMetrics, RemeshJobOp,
    RemeshJobParams, RemeshQuadricKind,
};
use crate::ops::remesh_query::orient2d;
use crate::ops::voxel::{
    build_sdf_from_mesh, build_voxel_field, surface_nets_full, surface_nets_to_mesh,
    VoxelFieldOptions, VoxelSign, VoxelSurfaceOptions,
};
use crate::query::deviation::{extract_tri_soup, surface_deviation, SurfaceDeviation};
use crate::uv::auto_uv;
use crate::uv::chart_full::{run_chart_job_full, ChartJobParams};
use crate::uv::fxem::{decode_fxem, encode_fxem, FxemNames};
use crate::uv::pack_full::{run_pack_job_full, PackJobParams, PackMethod, PackOrient, PackStack};
use crate::uv::sparse_full::WorkBudget;
use crate::uv::unwrap_full::{run_unwrap_job_full, PinMode, UnwrapJobParams, UnwrapMethod};

// ============================================================================================
// Legacy `lowpoly_faces` API (preserved intact for existing Rust/WASM callers)
// ============================================================================================

#[derive(Debug, Clone)]
pub struct LowpolyOptions {
    pub target_faces: usize,
    pub hard_angle_deg: f64,
    pub max_error: Option<f64>,
    pub roles_form_only: bool,
    pub quad_max_angle_deg: f64,
    pub quad_max_planarity: f64,
    pub auto_uv: bool,
    pub uv_resolution: u32,
    pub uv_padding_texels: f64,
    pub group_prefix: String,
    pub preserve_groups: bool,
    pub voxel_size: Option<f64>,
    pub silhouette_weight: f64,
    pub silhouette_eyes: Vec<Vec3>,
    pub tolerance: f64,
}

impl Default for LowpolyOptions {
    fn default() -> Self {
        Self {
            target_faces: 500,
            hard_angle_deg: 40.0,
            max_error: None,
            roles_form_only: false,
            quad_max_angle_deg: 15.0,
            quad_max_planarity: 0.02,
            auto_uv: true,
            uv_resolution: 512,
            uv_padding_texels: 4.0,
            group_prefix: "part_".to_string(),
            preserve_groups: true,
            voxel_size: None,
            silhouette_weight: 2.0,
            silhouette_eyes: Vec::new(),
            tolerance: 1e-5,
        }
    }
}

#[derive(Debug, Clone)]
pub struct LowpolyReport {
    pub triangles: usize,
    pub quads: usize,
    pub components: usize,
    pub used_voxel_fallback: bool,
    pub charts: usize,
}

pub fn lowpoly_faces(
    mesh: &mut EditMesh,
    faces: &[i32],
    opts: &LowpolyOptions,
) -> Result<LowpolyReport, KernelError> {
    let input_faces: Vec<i32> = faces
        .iter()
        .copied()
        .filter(|&f| {
            mesh.is_face_alive(f)
                && (!opts.roles_form_only
                    || ((mesh.f_flags[f as usize] & FACE_ROLE_MASK) >> FACE_ROLE_SHIFT) == 0)
        })
        .collect();
    if input_faces.is_empty() {
        return Err(KernelError::no_effect("lowpoly", "no matching faces selected"));
    }

    let comps = vertex_components(mesh, &input_faces);
    let extract_k = |m: &EditMesh, fs: &[i32]| -> Result<EditMesh, KernelError> {
        extract_faces_full(m, fs).map_err(|e| KernelError::precondition("lowpoly", e.message))
    };
    let mut shell = extract_k(mesh, &comps[0])?;
    let mut used_voxel = false;

    if comps.len() > 1 {
        let mut boolean_ok = true;
        for comp in comps.iter().skip(1) {
            let other = extract_k(mesh, comp)?;
            if boolean_op(&mut shell, &other, BooleanOp::Union, opts.tolerance).is_err() {
                boolean_ok = false;
                break;
            }
        }
        if !boolean_ok {
            used_voxel = true;
            let full = extract_k(mesh, &input_faces)?;
            let vs = opts.voxel_size.unwrap_or(0.05);
            let full_faces = full.faces();
            let sdf = build_sdf_from_mesh(&full, &full_faces, vs, 3, 0.0)?;
            shell = surface_nets_to_mesh(&sdf, 0.0, Attribution::default())?;
        }
    }

    let cos_thresh = opts.hard_angle_deg.to_radians().cos();
    for e in shell.edges() {
        if shell.is_boundary_edge(e) {
            continue;
        }
        let (f1, f2) = (shell.h_face[(e * 2) as usize], shell.h_face[(e * 2 + 1) as usize]);
        if f1 != NONE && f2 != NONE && dot(face_normal(&shell, f1), face_normal(&shell, f2)) < cos_thresh {
            shell.e_flags[e as usize] |= EDGE_SHARP;
        }
    }

    let shell_faces = shell.faces();
    let (tris_after, _) = qem_simplify(
        &mut shell,
        &shell_faces,
        &SimplifyOptions {
            target_faces: Some(opts.target_faces),
            max_error: opts.max_error,
            volume_preserving: true,
            max_aspect: None,
            max_valence: None,
            constraints: PreserveConstraints::default(),
            silhouette_weight: opts.silhouette_weight,
        },
        &opts.silhouette_eyes,
    )?;

    let simp_faces = shell.faces();
    let quads = cleanup_quads(&mut shell, &simp_faces, opts.quad_max_angle_deg, opts.quad_max_planarity)
        .unwrap_or(0);

    let charts = if opts.auto_uv {
        let uv_faces = shell.faces();
        auto_uv(
            &mut shell,
            &uv_faces,
            opts.hard_angle_deg.max(45.0),
            true,
            opts.uv_resolution,
            opts.uv_padding_texels,
            true,
            CornerChannelKind::Uv0,
        )?
    } else {
        0
    };

    let final_faces = shell.faces();
    let out_comps = vertex_components(&shell, &final_faces);
    for (ci, comp) in out_comps.iter().enumerate() {
        let already_grouped = opts.preserve_groups
            && comp.iter().any(|&f| {
                shell.tag_names.iter().enumerate().any(|(ti, n)| {
                    n.starts_with(&opts.group_prefix) && shell.has_tag(f, ti as i32)
                })
            });
        if !already_grouped && !opts.group_prefix.is_empty() {
            let ti = shell.tag_index(&format!("{}{}", opts.group_prefix, ci), true);
            for &f in comp {
                shell.add_tag(f, ti);
            }
        }
    }

    delete_faces_full(mesh, &input_faces);
    crate::ops::assembly::append_mesh(mesh, &shell, [0.0, 0.0, 0.0], Attribution::default())?;

    Ok(LowpolyReport {
        triangles: tris_after,
        quads,
        components: out_comps.len(),
        used_voxel_fallback: used_voxel,
        charts,
    })
}

// ============================================================================================
// Full-contract `lowpoly_full` types & constants (parity with `packages/modeling/src/lowpoly.ts`)
// ============================================================================================

const MIN_QUAD_RATIO: f64 = 0.85;
const MAX_DEVIATION: f64 = 0.02;
const TILING_ERROR: f64 = 1e-4;
const SIMPLIFY_RELATIVE_DEVIATION: f64 = 0.02;
const DEFAULT_WORK_BUDGET: f64 = 50_000_000.0;
const CROSS_SCAN: usize = 256;
const CREASE_COS: f64 = 0.9999;
const STRAY_REACH: f64 = 1e-2;
const SLIVER_SIZE: f64 = 1e-3;
const SLIVER_SHARE: f64 = 0.1;
const VALUE_TOLERANCE: f64 = 1e-5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LowpolyUnionMode {
    Auto,
    Exact,
    Voxel,
    None,
}

impl LowpolyUnionMode {
    pub fn parse_str(s: &str) -> Option<Self> {
        match s {
            "auto" => Some(Self::Auto),
            "exact" | "boolean" => Some(Self::Exact),
            "voxel" => Some(Self::Voxel),
            "none" => Some(Self::None),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct LowpolyUnionOptions {
    pub mode: LowpolyUnionMode,
    pub voxel_size: Option<f64>,
}

impl Default for LowpolyUnionOptions {
    fn default() -> Self {
        Self { mode: LowpolyUnionMode::Auto, voxel_size: None }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct LowpolyQuadOptions {
    pub max_angle: f64,
    pub max_planarity: f64,
}

impl Default for LowpolyQuadOptions {
    fn default() -> Self {
        Self { max_angle: 15.0, max_planarity: 0.02 }
    }
}

#[derive(Debug, Clone)]
pub struct LowpolyUvOptions {
    pub channel: CornerChannelKind,
    pub resolution: usize,
    pub padding: usize,
    pub max_charts: usize,
    pub max_distortion: f64,
    pub max_normal_deviation: f64,
    pub method: UnwrapMethod,
    pub refine_slim: bool,
    pub pack: Option<PackJobParams>,
}

impl Default for LowpolyUvOptions {
    fn default() -> Self {
        Self {
            channel: CornerChannelKind::Uv0,
            resolution: 1024,
            padding: 4,
            max_charts: 100,
            max_distortion: 1.5,
            max_normal_deviation: 45.0,
            method: UnwrapMethod::Lscm,
            refine_slim: false,
            pack: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct LowpolyTagsOptions {
    pub group_prefix: String,
    pub preserve_groups: bool,
}

#[derive(Debug, Clone)]
pub struct LowpolyFullOptions {
    pub union: LowpolyUnionOptions,
    pub target_faces: i64,
    pub hard_angle: f64,
    pub max_error: Option<f64>,
    pub silhouette_eyes: Vec<Vec3>,
    pub silhouette_weight: Option<f64>,
    pub slivers: Option<f64>,
    pub quads: Option<LowpolyQuadOptions>,
    pub uv: Option<LowpolyUvOptions>,
    pub tags: Option<LowpolyTagsOptions>,
    pub roles_form_only: bool,
    pub tolerance: f64,
    pub work_budget: f64,
}

impl Default for LowpolyFullOptions {
    fn default() -> Self {
        Self {
            union: LowpolyUnionOptions::default(),
            target_faces: 300,
            hard_angle: 45.0,
            max_error: None,
            silhouette_eyes: Vec::new(),
            silhouette_weight: None,
            slivers: None,
            quads: Some(LowpolyQuadOptions::default()),
            uv: None,
            tags: None,
            roles_form_only: false,
            tolerance: 1e-5,
            work_budget: DEFAULT_WORK_BUDGET,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LowpolyUnionKind {
    None,
    Exact,
    Voxel,
    Mixed,
}

impl LowpolyUnionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Exact => "exact",
            Self::Voxel => "voxel",
            Self::Mixed => "mixed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LowpolyIssueCode {
    NotClosed,
    Deviation,
    Silhouette,
    QuadRatio,
    Valence,
    Planarity,
    OverBudget,
}

impl LowpolyIssueCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotClosed => "not-closed",
            Self::Deviation => "deviation",
            Self::Silhouette => "silhouette",
            Self::QuadRatio => "quad-ratio",
            Self::Valence => "valence",
            Self::Planarity => "planarity",
            Self::OverBudget => "over-budget",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LowpolyIssue {
    pub code: LowpolyIssueCode,
    pub severity: &'static str,
    pub detail_json: String,
}

impl LowpolyIssue {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"code\":{},\"severity\":{},\"detail\":{}}}",
            json_escape(self.code.as_str()),
            json_escape(self.severity),
            self.detail_json
        )
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LowpolyLostBySource {
    pub labels: usize,
    pub materials: usize,
    pub corners: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LowpolyLost {
    pub labels: BTreeMap<String, usize>,
    pub materials: BTreeMap<String, usize>,
    pub corners: BTreeMap<String, usize>,
    pub roles: BTreeMap<String, usize>,
    pub seams: usize,
    pub by_source: BTreeMap<String, LowpolyLostBySource>,
}

impl LowpolyLost {
    pub fn to_json(&self) -> String {
        let by: Vec<String> = self
            .by_source
            .iter()
            .map(|(k, v)| {
                format!(
                    "{}:{{\"labels\":{},\"materials\":{},\"corners\":{}}}",
                    json_escape(k),
                    v.labels,
                    v.materials,
                    v.corners
                )
            })
            .collect();
        format!(
            "{{\"labels\":{},\"materials\":{},\"corners\":{},\"roles\":{},\"seams\":{},\"bySource\":{{{}}}}}",
            fmt_usize_map(&self.labels),
            fmt_usize_map(&self.materials),
            fmt_usize_map(&self.corners),
            fmt_usize_map(&self.roles),
            self.seams,
            by.join(",")
        )
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct LowpolySlivers {
    pub width: f64,
    pub found: usize,
    pub removed: usize,
    pub kept: usize,
    pub max_move: f64,
    pub volume_change: f64,
}

impl LowpolySlivers {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"width\":{},\"found\":{},\"removed\":{},\"kept\":{},\"maxMove\":{},\"volumeChange\":{}}}",
            fmt_f64(self.width),
            self.found,
            self.removed,
            self.kept,
            fmt_f64(self.max_move),
            fmt_f64(self.volume_change)
        )
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct LowpolyGroupInfo {
    pub tag: Option<String>,
    pub faces: usize,
    pub closed: bool,
    pub volume: f64,
    pub sources: Vec<String>,
}

impl LowpolyGroupInfo {
    pub fn to_json(&self) -> String {
        let mut fields = Vec::with_capacity(5);
        if let Some(ref tag) = self.tag {
            fields.push(format!("\"tag\":{}", json_escape(tag)));
        }
        fields.push(format!("\"faces\":{}", self.faces));
        fields.push(format!("\"closed\":{}", self.closed));
        fields.push(format!("\"volume\":{}", fmt_f64(self.volume)));
        let srcs: Vec<String> = self.sources.iter().map(|s| json_escape(s)).collect();
        fields.push(format!("\"sources\":[{}]", srcs.join(",")));
        format!("{{{}}}", fields.join(","))
    }
}

#[derive(Debug, Clone)]
pub struct LowpolyDiagnostic {
    pub severity: &'static str,
    pub message: String,
    pub detail_json: String,
}

impl LowpolyDiagnostic {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"severity\":{},\"message\":{},\"detail\":{}}}",
            json_escape(self.severity),
            json_escape(&self.message),
            self.detail_json
        )
    }
}

#[derive(Debug, Clone)]
pub struct LowpolyFullReport {
    pub face_count: usize,
    pub pass: bool,
    pub issues: Vec<LowpolyIssue>,
    pub union: LowpolyUnionKind,
    pub fallback: bool,
    pub exact_error: Option<String>,
    pub voxel_size: Option<f64>,
    pub clusters: Option<usize>,
    pub lost: Option<LowpolyLost>,
    pub parts: usize,
    pub part_volumes: Vec<f64>,
    pub components: Vec<LowpolyGroupInfo>,
    pub tris: usize,
    pub quad_area_ratio: f64,
    pub regular_valence: f64,
    pub high_valence: usize,
    pub planarity_p99: f64,
    pub deviation: SurfaceDeviation,
    pub scale: f64,
    pub simplify_json: String,
    pub slivers: Option<LowpolySlivers>,
    pub diagnostics: Vec<LowpolyDiagnostic>,
}

impl LowpolyFullReport {
    /// Serialize the exact `LowpolyReport` info diagnostic `detail` object matching `lowpoly.ts`.
    pub fn detail_json(&self) -> String {
        let issues_json: Vec<String> = self.issues.iter().map(|i| i.to_json()).collect();
        let part_vols_json: Vec<String> = self.part_volumes.iter().map(|&v| fmt_f64(v)).collect();
        let comps_json: Vec<String> = self.components.iter().map(|c| c.to_json()).collect();
        let mut fields = vec![
            format!("\"pass\":{}", self.pass),
            format!("\"issues\":[{}]", issues_json.join(",")),
            format!("\"union\":{}", json_escape(self.union.as_str())),
            format!("\"fallback\":{}", self.fallback),
        ];
        if let Some(ref err) = self.exact_error {
            fields.push(format!("\"exactError\":{}", json_escape(err)));
        }
        if let Some(vs) = self.voxel_size {
            fields.push(format!("\"voxelSize\":{}", fmt_f64(vs)));
        }
        if let Some(cl) = self.clusters {
            fields.push(format!("\"clusters\":{cl}"));
        }
        if let Some(ref lost) = self.lost {
            fields.push(format!("\"lost\":{}", lost.to_json()));
        }
        fields.push(format!("\"parts\":{}", self.parts));
        fields.push(format!("\"partVolumes\":[{}]", part_vols_json.join(",")));
        fields.push(format!("\"components\":[{}]", comps_json.join(",")));
        fields.push(format!("\"tris\":{}", self.tris));
        fields.push(format!("\"quadAreaRatio\":{}", fmt_f64(self.quad_area_ratio)));
        fields.push(format!("\"regularValence\":{}", fmt_f64(self.regular_valence)));
        fields.push(format!("\"highValence\":{}", self.high_valence));
        fields.push(format!("\"planarityP99\":{}", fmt_f64(self.planarity_p99)));
        fields.push(format!("\"hausdorff\":{}", fmt_f64(self.deviation.distance.max)));
        fields.push(format!("\"hausdorffMean\":{}", fmt_f64(self.deviation.distance.mean)));
        fields.push(format!(
            "\"signed\":{{\"inside\":{{\"max\":{},\"p95\":{}}},\"outside\":{{\"max\":{},\"p95\":{}}}}}",
            fmt_f64(self.deviation.signed.inside.max),
            fmt_f64(self.deviation.signed.inside.p95),
            fmt_f64(self.deviation.signed.outside.max),
            fmt_f64(self.deviation.signed.outside.p95),
        ));
        fields.push(format!("\"simplify\":{}", self.simplify_json));
        if let Some(ref slivers) = self.slivers {
            fields.push(format!("\"slivers\":{}", slivers.to_json()));
        }
        format!("{{{}}}", fields.join(","))
    }

    /// Serialize full report including role count (`lowpoly`), `detail`, `scale`, and `diagnostics`.
    pub fn to_json(&self) -> String {
        let diags_json: Vec<String> = self.diagnostics.iter().map(|d| d.to_json()).collect();
        format!(
            "{{\"lowpoly\":{},\"scale\":{},\"detail\":{},\"diagnostics\":[{}]}}",
            self.face_count,
            fmt_f64(self.scale),
            self.detail_json(),
            diags_json.join(",")
        )
    }
}

// ============================================================================================
// JSON, Error, Geometry, Topology, Census, and Mesh Helpers
// ============================================================================================

fn fmt_f64(v: f64) -> String {
    if v.is_finite() { format!("{v}") } else { "null".to_string() }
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
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn fmt_usize_map(map: &BTreeMap<String, usize>) -> String {
    let items: Vec<String> = map.iter().map(|(k, v)| format!("{}:{v}", json_escape(k))).collect();
    format!("{{{}}}", items.join(","))
}

fn fmt_vec3(p: Vec3) -> String {
    format!("[{},{},{}]", fmt_f64(p[0]), fmt_f64(p[1]), fmt_f64(p[2]))
}

fn invalid_arg(message: impl Into<String>, detail_json: String) -> BevelError {
    BevelError { code: "model-invalid-argument", message: message.into(), detail_json, hint: None }
}

fn failed_precondition(message: impl Into<String>, detail_json: String, hint: Option<&str>) -> BevelError {
    BevelError {
        code: "model-precondition",
        message: message.into(),
        detail_json,
        hint: hint.map(|s| s.to_string()),
    }
}

fn kernel_err(err: KernelError) -> BevelError {
    if err.field == "work-budget" || err.code == KernelErrorCode::WorkBudget {
        return BevelError {
            code: "model-work-budget",
            message: err.reason,
            detail_json: "{}".to_string(),
            hint: None,
        };
    }
    BevelError::from_kernel(err)
}

fn part_role_str(mesh: &EditMesh, f: i32) -> &'static str {
    match (mesh.f_flags[f as usize] & FACE_ROLE_MASK) >> FACE_ROLE_SHIFT {
        1 => "detail",
        2 => "tool",
        _ => "form",
    }
}

/// Vertex-connected face components ordered by ascending first face, with each component sorted ascending.
fn vertex_components(mesh: &EditMesh, faces: &[i32]) -> Vec<Vec<i32>> {
    let mut sorted: Vec<i32> = faces.iter().copied().filter(|&f| mesh.is_face_alive(f)).collect();
    sorted.sort_unstable();
    sorted.dedup();
    if sorted.is_empty() {
        return Vec::new();
    }
    let mut parent: Vec<usize> = (0..mesh.vertex_high_water.max(0) as usize).collect();
    let find = |parent: &mut [usize], mut x: usize| -> usize {
        let mut r = x;
        while parent[r] != r {
            r = parent[r];
        }
        while parent[x] != r {
            let next = parent[x];
            parent[x] = r;
            x = next;
        }
        r
    };
    for &f in &sorted {
        let start = mesh.f_half[f as usize];
        if start == NONE {
            continue;
        }
        let mut owner = find(&mut parent, mesh.h_vert[start as usize] as usize);
        let mut h = mesh.h_next[start as usize];
        while h != start && h != NONE {
            let other = find(&mut parent, mesh.h_vert[h as usize] as usize);
            if owner < other {
                parent[other] = owner;
            } else if other < owner {
                parent[owner] = other;
                owner = other;
            }
            h = mesh.h_next[h as usize];
        }
    }
    let mut groups: Vec<Vec<i32>> = Vec::new();
    let mut root_to_group: BTreeMap<usize, usize> = BTreeMap::new();
    for &f in &sorted {
        let start = mesh.f_half[f as usize];
        if start == NONE {
            continue;
        }
        let r = find(&mut parent, mesh.h_vert[start as usize] as usize);
        if let Some(&gi) = root_to_group.get(&r) {
            groups[gi].push(f);
        } else {
            root_to_group.insert(r, groups.len());
            groups.push(vec![f]);
        }
    }
    groups
}

fn closed_faces(mesh: &EditMesh, faces: &[i32]) -> bool {
    let own: BTreeSet<i32> = faces.iter().copied().collect();
    for &f in faces {
        if !mesh.is_face_alive(f) {
            return false;
        }
        for h in mesh.face_halves(f) {
            let other = mesh.h_face[(h ^ 1) as usize];
            if other == NONE || !own.contains(&other) {
                return false;
            }
        }
    }
    true
}

fn faces_volume(mesh: &EditMesh, faces: &[i32]) -> f64 {
    let Some(&first) = faces.first() else { return 0.0; };
    let start = mesh.f_half[first as usize];
    if start == NONE {
        return 0.0;
    }
    let pivot = mesh.position(mesh.h_vert[start as usize]);
    faces_volume_about(mesh, faces.iter().copied(), pivot)
}

fn faces_area(mesh: &EditMesh, faces: &[i32]) -> f64 {
    faces.iter().map(|&f| face_area(mesh, f)).sum()
}

fn bounds_from_iter(iter: impl Iterator<Item = Vec3>) -> (Vec3, Vec3) {
    let (mut min, mut max, mut any) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3], false);
    for p in iter {
        any = true;
        for k in 0..3 {
            min[k] = min[k].min(p[k]);
            max[k] = max[k].max(p[k]);
        }
    }
    if any { (min, max) } else { ([0.0; 3], [0.0; 3]) }
}

fn vertex_bounds(mesh: &EditMesh) -> (Vec3, Vec3) {
    bounds_from_iter(mesh.vertices().into_iter().map(|v| mesh.position(v)))
}

fn face_bounds(mesh: &EditMesh, faces: &[i32]) -> (Vec3, Vec3) {
    bounds_from_iter(
        faces
            .iter()
            .copied()
            .filter(|&f| mesh.is_face_alive(f))
            .flat_map(|f| mesh.face_vertices(f))
            .map(|v| mesh.position(v)),
    )
}

fn extents(mesh: &EditMesh) -> Vec3 {
    let (min, max) = vertex_bounds(mesh);
    [max[0] - min[0], max[1] - min[1], max[2] - min[2]]
}

fn triangle_count(mesh: &EditMesh) -> usize {
    mesh.faces()
        .into_iter()
        .map(|f| (mesh.f_len[f as usize].max(0) as usize).saturating_sub(2))
        .sum()
}

fn default_voxel_size(mesh: &EditMesh, parts: &[Vec<i32>]) -> f64 {
    let [x, y, z] = extents(mesh);
    let longest = x.max(y).max(z);
    let mut thinnest = f64::INFINITY;
    for part in parts {
        let (min, max) = face_bounds(mesh, part);
        thinnest = thinnest.min(max[0] - min[0]).min(max[1] - min[1]).min(max[2] - min[2]);
    }
    (longest / 16.0).min((longest / 64.0).max(thinnest / 2.0))
}

fn bounds_overlap(a: (Vec3, Vec3), b: (Vec3, Vec3), pad: f64) -> bool {
    (0..3).all(|i| a.0[i] - pad <= b.1[i] && b.0[i] - pad <= a.1[i])
}

fn extract_faces_full(src: &EditMesh, faces: &[i32]) -> Result<EditMesh, BevelError> {
    let mut dst = EditMesh::new();
    dst.tag_names = src.tag_names.clone();
    dst.label_names = src.label_names.clone();
    dst.role_names = src.role_names.clone();
    dst.material_names = src.material_names.clone();
    dst.reserve_tag_words(src.tag_words);

    let active_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
        .into_iter()
        .filter(|&k| src.channels[k as usize].is_some())
        .collect();
    let mut vmap: BTreeMap<i32, i32> = BTreeMap::new();
    for &f in faces {
        if !src.is_face_alive(f) {
            continue;
        }
        let from_halves = src.face_halves(f);
        let mut loop_verts = Vec::with_capacity(from_halves.len());
        for &h in &from_halves {
            let v = src.h_vert[h as usize];
            let nv = if let Some(&id) = vmap.get(&v) {
                id
            } else {
                let p = src.position(v);
                let id = dst.add_vertex(p[0], p[1], p[2]).map_err(kernel_err)?;
                vmap.insert(v, id);
                id
            };
            loop_verts.push(nv);
        }
        let Ok(g) = dst.add_face(&loop_verts, 0) else { continue; };
        src.copy_face_attributes_to(f, &mut dst, g);
        let to_halves = dst.face_halves(g);
        for (i, &h) in from_halves.iter().enumerate() {
            let th = to_halves[i];
            for &ch in &active_channels {
                if let Some(val) = src.corner(ch, h) {
                    dst.set_corner(ch, th, val);
                }
            }
            let flags = src.e_flags[(h >> 1) as usize];
            if flags != 0 {
                dst.e_flags[(th >> 1) as usize] = flags;
            }
        }
    }
    Ok(dst)
}

fn clone_mesh_full(src: &EditMesh) -> Result<EditMesh, BevelError> {
    extract_faces_full(src, &src.faces())
}

fn append_mesh_full(dst: &mut EditMesh, src: &EditMesh) -> Result<usize, BevelError> {
    let src_faces = src.faces();
    if src_faces.is_empty() {
        return Ok(0);
    }
    let mut v_map: Vec<i32> = vec![NONE; src.vertex_high_water.max(0) as usize];
    for v in src.vertices() {
        let p = src.position(v);
        v_map[v as usize] = dst.add_vertex(p[0], p[1], p[2]).map_err(kernel_err)?;
    }
    let tag_map: Vec<i32> = src.tag_names.iter().map(|n| dst.tag_index(n, true)).collect();
    let mat_map: Vec<i32> = src.material_names.iter().map(|n| dst.name_index_material(n)).collect();
    let label_map: Vec<i32> = src
        .label_names
        .iter()
        .enumerate()
        .map(|(i, n)| if i == 0 || n.is_empty() { 0 } else { dst.name_index_label(n) })
        .collect();
    let role_map: Vec<i32> = src
        .role_names
        .iter()
        .enumerate()
        .map(|(i, n)| if i == 0 || n.is_empty() { 0 } else { dst.name_index_role(n) })
        .collect();
    let active_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
        .into_iter()
        .filter(|&k| src.channels[k as usize].is_some())
        .collect();

    for &f in &src_faces {
        let from_halves = src.face_halves(f);
        let loop_verts: Vec<i32> = from_halves.iter().map(|&h| v_map[src.h_vert[h as usize] as usize]).collect();
        let dst_mat = mat_map.get(src.f_material[f as usize].max(0) as usize).copied().unwrap_or(0);
        let g = dst.add_face(&loop_verts, dst_mat).map_err(kernel_err)?;
        dst.f_flags[g as usize] = src.f_flags[f as usize];
        dst.f_label[g as usize] = label_map.get(src.f_label[f as usize].max(0) as usize).copied().unwrap_or(0);
        dst.f_role[g as usize] = role_map.get(src.f_role[f as usize].max(0) as usize).copied().unwrap_or(0);
        for (ti, &dst_ti) in tag_map.iter().enumerate() {
            if src.has_tag(f, ti as i32) {
                dst.add_tag(g, dst_ti);
            }
        }
        let to_halves = dst.face_halves(g);
        for (i, &h) in from_halves.iter().enumerate() {
            let th = to_halves[i];
            for &ch in &active_channels {
                if let Some(val) = src.corner(ch, h) {
                    dst.set_corner(ch, th, val);
                }
            }
            let flags = src.e_flags[(h >> 1) as usize];
            if flags != 0 {
                let eo = (th >> 1) as usize;
                dst.e_flags[eo] = merge_flags(dst.e_flags[eo], flags);
            }
        }
    }
    Ok(src_faces.len())
}

fn delete_faces_full(mesh: &mut EditMesh, faces: &[i32]) {
    let mut touched: BTreeSet<i32> = BTreeSet::new();
    for &f in faces {
        if mesh.is_face_alive(f) {
            touched.extend(mesh.face_vertices(f));
            mesh.remove_face(f);
        }
    }
    let mut used: BTreeSet<i32> = BTreeSet::new();
    for f in mesh.faces() {
        used.extend(mesh.face_vertices(f));
    }
    for v in touched {
        if !used.contains(&v) && mesh.is_vertex_alive(v) {
            mesh.remove_vertex(v);
        }
    }
}

// ============================================================================================
// Census & Voxel Loss Accounting (matching `lowpoly.ts` lines 155-272)
// ============================================================================================

#[derive(Default)]
struct Census {
    labels: BTreeMap<String, usize>,
    materials: BTreeMap<String, usize>,
    corners: BTreeMap<String, usize>,
    roles: BTreeMap<String, usize>,
    owners: BTreeMap<String, LowpolyLostBySource>,
    seams: usize,
}

fn bump(map: &mut BTreeMap<String, usize>, key: &str, n: usize) {
    *map.entry(key.to_string()).or_insert(0) += n;
}

fn census(mesh: &EditMesh) -> Census {
    let mut out = Census::default();
    let active_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
        .into_iter()
        .filter(|&k| mesh.channels[k as usize].is_some())
        .collect();
    for f in mesh.faces() {
        let label = mesh.f_label[f as usize];
        let material = mesh.f_material[f as usize];
        let role = part_role_str(mesh, f);
        let halves = mesh.face_halves(f);
        let mut corner_count = 0usize;
        for &ch_kind in &active_channels {
            if let Some(ref ch) = mesh.channels[ch_kind as usize] {
                let n = halves.iter().filter(|&&h| ch.set.get(h as usize).copied().unwrap_or(0) != 0).count();
                if n > 0 {
                    bump(&mut out.corners, ch_kind.name(), n);
                }
                corner_count += n;
            }
        }
        let lost_label = usize::from(label != 0);
        let lost_material = usize::from(material != 0);
        if lost_label == 1 {
            if let Some(name) = mesh.label_names.get(label as usize) {
                bump(&mut out.labels, name, 1);
            }
        }
        if lost_material == 1 {
            if let Some(name) = mesh.material_names.get(material as usize) {
                bump(&mut out.materials, name, 1);
            }
        }
        if role != "form" {
            bump(&mut out.roles, role, 1);
        }
        if lost_label + lost_material + corner_count == 0 {
            continue;
        }
        let mut owners: Vec<String> = mesh
            .tag_names
            .iter()
            .enumerate()
            .filter(|&(t, _)| mesh.has_tag(f, t as i32))
            .map(|(_, n)| n.clone())
            .collect();
        if owners.is_empty() {
            owners.push("untagged".to_string());
        }
        for owner in owners {
            let entry = out.owners.entry(owner).or_default();
            entry.labels += lost_label;
            entry.materials += lost_material;
            entry.corners += corner_count;
        }
    }
    for e in mesh.edges() {
        if (mesh.e_flags[e as usize] & EDGE_SEAM) != 0 {
            out.seams += 1;
        }
    }
    out
}

fn shortfall(before: &BTreeMap<String, usize>, after: &BTreeMap<String, usize>) -> BTreeMap<String, usize> {
    before
        .iter()
        .filter_map(|(k, &n)| {
            let missing = n.saturating_sub(after.get(k).copied().unwrap_or(0));
            (missing > 0).then(|| (k.clone(), missing))
        })
        .collect()
}

fn voxel_loss(before: &Census, rebuilt: &EditMesh) -> LowpolyLost {
    let after = census(rebuilt);
    let mut by_source = BTreeMap::new();
    for (owner, was) in &before.owners {
        let now = after.owners.get(owner);
        let entry = LowpolyLostBySource {
            labels: was.labels.saturating_sub(now.map_or(0, |x| x.labels)),
            materials: was.materials.saturating_sub(now.map_or(0, |x| x.materials)),
            corners: was.corners.saturating_sub(now.map_or(0, |x| x.corners)),
        };
        if entry.labels + entry.materials + entry.corners > 0 {
            by_source.insert(owner.clone(), entry);
        }
    }
    LowpolyLost {
        labels: shortfall(&before.labels, &after.labels),
        materials: shortfall(&before.materials, &after.materials),
        corners: shortfall(&before.corners, &after.corners),
        roles: shortfall(&before.roles, &after.roles),
        seams: before.seams.saturating_sub(after.seams),
        by_source,
    }
}

fn sum_maps(a: &BTreeMap<String, usize>, b: &BTreeMap<String, usize>) -> BTreeMap<String, usize> {
    let mut out = a.clone();
    for (k, &n) in b {
        *out.entry(k.clone()).or_insert(0) += n;
    }
    out
}

fn sum_lost(a: Option<LowpolyLost>, b: LowpolyLost) -> LowpolyLost {
    let Some(a) = a else { return b; };
    let mut by_source = a.by_source.clone();
    for (k, v) in b.by_source {
        let e = by_source.entry(k).or_default();
        e.labels += v.labels;
        e.materials += v.materials;
        e.corners += v.corners;
    }
    LowpolyLost {
        labels: sum_maps(&a.labels, &b.labels),
        materials: sum_maps(&a.materials, &b.materials),
        corners: sum_maps(&a.corners, &b.corners),
        roles: sum_maps(&a.roles, &b.roles),
        seams: a.seams + b.seams,
        by_source,
    }
}

// ============================================================================================
// Quad Metrics & Sliver Helpers
// ============================================================================================

struct QuadQuality {
    quad_area_ratio: f64,
    planarity_p99: f64,
    regular_valence: f64,
    high_valence: usize,
}

fn quad_planarity(p: [Vec3; 4]) -> f64 {
    let (u, v) = (sub(p[2], p[0]), sub(p[3], p[1]));
    let n = cross(u, v);
    let (l, diag) = (length(n), length(u).max(length(v)));
    if !(l > 0.0) || !(diag > 0.0) { f64::INFINITY } else { dot(sub(p[1], p[0]), n).abs() / l / diag }
}

fn quad_metrics(mesh: &EditMesh, faces: &[i32]) -> QuadQuality {
    let chosen: BTreeSet<i32> = faces.iter().copied().collect();
    let (mut quad_area, mut total_area) = (0.0, 0.0);
    let mut planarities = Vec::new();
    let mut valence: BTreeMap<i32, usize> = BTreeMap::new();
    let mut boundary: BTreeSet<i32> = BTreeSet::new();

    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let halves = mesh.face_halves(f);
        let a = face_area(mesh, f);
        total_area += a;
        if halves.len() == 4 {
            quad_area += a;
            planarities.push(quad_planarity([
                mesh.position(mesh.h_vert[halves[0] as usize]),
                mesh.position(mesh.h_vert[halves[1] as usize]),
                mesh.position(mesh.h_vert[halves[2] as usize]),
                mesh.position(mesh.h_vert[halves[3] as usize]),
            ]));
        }
        for &h in &halves {
            let v = mesh.h_vert[h as usize];
            *valence.entry(v).or_insert(0) += 1;
            if !chosen.contains(&mesh.h_face[(h ^ 1) as usize]) {
                boundary.insert(v);
                boundary.insert(mesh.h_vert[(h ^ 1) as usize]);
            }
        }
    }
    let (mut interior, mut regular, mut high_valence) = (0usize, 0usize, 0usize);
    for (v, k) in valence {
        if boundary.contains(&v) {
            continue;
        }
        interior += 1;
        if (3..=6).contains(&k) {
            regular += 1;
        }
        if k > 6 {
            high_valence += 1;
        }
    }
    planarities.sort_by(|a, b| a.total_cmp(b));
    let planarity_p99 = if planarities.is_empty() {
        0.0
    } else {
        planarities[(((planarities.len() as f64) * 0.99).floor() as usize).min(planarities.len() - 1)]
    };
    QuadQuality {
        quad_area_ratio: if total_area > 0.0 { quad_area / total_area } else { 0.0 },
        planarity_p99,
        regular_valence: if interior == 0 { 1.0 } else { (regular as f64) / (interior as f64) },
        high_valence,
    }
}

fn loop_width(points: &[Vec3]) -> f64 {
    if points.is_empty() {
        return 0.0;
    }
    let (mut longest, mut from) = (-1.0f64, 0usize);
    for i in 0..points.len() {
        let d = sub(points[(i + 1) % points.len()], points[i]);
        let l = dot(d, d);
        if l > longest {
            longest = l;
            from = i;
        }
    }
    let a = points[from];
    let d = sub(points[(from + 1) % points.len()], a);
    let len2 = dot(d, d);
    let mut width = 0.0f64;
    for &p in points {
        let r = sub(p, a);
        let t = if len2 > 0.0 { dot(r, d) / len2 } else { 0.0 };
        width = width.max(length(sub(r, [d[0] * t, d[1] * t, d[2] * t])));
    }
    width
}

fn count_sliver_faces(mesh: &EditMesh, faces: &[i32], width: f64) -> usize {
    faces
        .iter()
        .filter(|&&f| {
            mesh.is_face_alive(f) && {
                let pts: Vec<Vec3> = mesh.face_vertices(f).into_iter().map(|v| mesh.position(v)).collect();
                loop_width(&pts) <= width
            }
        })
        .count()
}

fn clear_slivers(work: &mut EditMesh, width: f64, tolerance: f64) -> Result<LowpolySlivers, BevelError> {
    let all = work.faces();
    let found = count_sliver_faces(work, &all, width);
    let volume = faces_volume(work, &all);
    let (mut removed, mut max_move) = (0usize, 0.0f64);
    for slack in [tolerance, width] {
        let cur = work.faces();
        let done = cleanup_slivers_report(work, &cur, width, slack).map_err(kernel_err)?;
        removed += done.changed;
        for site in &done.sites {
            max_move = max_move.max(site.deviation);
        }
    }
    let after = work.faces();
    let kept = count_sliver_faces(work, &after, width);
    let volume_after = faces_volume(work, &after);
    Ok(LowpolySlivers {
        width,
        found,
        removed,
        kept,
        max_move,
        volume_change: if volume == 0.0 { 0.0 } else { (volume_after - volume) / volume },
    })
}

// ============================================================================================
// Full-Contract Exact Boolean Union (matching `boolean.ts:booleanOp(..., 'union', ...)`)
// ============================================================================================

#[derive(Clone, Copy)]
struct SourceKey {
    operand: usize,
    face: i32,
}

fn barycentric(p: Vec3, a: Vec3, b: Vec3, c: Vec3) -> [f64; 3] {
    let (v0, v1, v2) = (sub(b, a), sub(c, a), sub(p, a));
    let (d00, d01, d11, d20, d21) = (dot(v0, v0), dot(v0, v1), dot(v1, v1), dot(v2, v0), dot(v2, v1));
    let denom = d00 * d11 - d01 * d01;
    if denom == 0.0 {
        return [1.0, 0.0, 0.0];
    }
    let v = (d11 * d20 - d01 * d21) / denom;
    let w = (d00 * d21 - d01 * d20) / denom;
    [1.0 - v - w, v, w]
}

fn on_segment(p: Vec3, a: Vec3, b: Vec3, eps: f64) -> bool {
    let d = sub(b, a);
    let len2 = dot(d, d);
    if len2 == 0.0 {
        return false;
    }
    let t = dot(sub(p, a), d) / len2;
    if !(-1e-9..=1.0 + 1e-9).contains(&t) {
        return false;
    }
    let off = sub(sub(p, a), [d[0] * t, d[1] * t, d[2] * t]);
    dot(off, off) <= eps * eps
}

fn inside_face(mesh: &EditMesh, f: i32, p: Vec3, eps: f64) -> bool {
    let pts: Vec<Vec3> = mesh.face_vertices(f).into_iter().map(|v| mesh.position(v)).collect();
    if pts.len() < 3 {
        return false;
    }
    let n = newell(&pts);
    let drop = if n[0].abs() >= n[1].abs() && n[0].abs() >= n[2].abs() {
        0
    } else if n[1].abs() >= n[2].abs() {
        1
    } else {
        2
    };
    let (u, w) = ((drop + 1) % 3, (drop + 2) % 3);
    let (mut inside, mut j) = (false, pts.len() - 1);
    for i in 0..pts.len() {
        let (a, b) = (pts[j], pts[i]);
        if on_segment(p, a, b, eps) {
            return true;
        }
        if (a[w] > p[w]) != (b[w] > p[w])
            && (orient2d(a[u], a[w], b[u], b[w], p[u], p[w]) > 0.0) == (b[w] > a[w])
        {
            inside = !inside;
        }
        j = i;
    }
    inside
}

fn interior_point(mesh: &EditMesh, f: i32) -> Vec3 {
    let pts: Vec<Vec3> = mesh.face_vertices(f).into_iter().map(|v| mesh.position(v)).collect();
    let Some(indices) = triangulate_loop(&pts) else { return face_centroid(mesh, f); };
    let (mut best, mut best_area) = (face_centroid(mesh, f), -1.0f64);
    for tri in indices.chunks_exact(3) {
        let (a, b, c) = (pts[tri[0]], pts[tri[1]], pts[tri[2]]);
        let n = newell(&[a, b, c]);
        let size = dot(n, n);
        if size > best_area {
            best_area = size;
            best = [(a[0] + b[0] + c[0]) / 3.0, (a[1] + b[1] + c[1]) / 3.0, (a[2] + b[2] + c[2]) / 3.0];
        }
    }
    best
}

fn on_source_face(
    result: &EditMesh,
    face: i32,
    source: &EditMesh,
    source_face: i32,
    source_tris: Option<&Vec<[i32; 3]>>,
    tolerance: f64,
) -> bool {
    let outline: Vec<Vec3> = source.face_vertices(source_face).into_iter().map(|v| source.position(v)).collect();
    if outline.is_empty() {
        return false;
    }
    let normal = normalize(newell(&outline));
    let origin = outline[0];
    let in_plane = |p: Vec3| dot(sub(p, origin), normal).abs() <= tolerance;
    let vertices: Vec<Vec3> = result.face_vertices(face).into_iter().map(|v| result.position(v)).collect();
    if outline.iter().all(|&p| in_plane(p)) {
        return vertices.iter().all(|&p| in_plane(p))
            && inside_face(source, source_face, interior_point(result, face), tolerance);
    }
    let Some(tris) = source_tris else { return false; };
    let surface: Vec<[Vec3; 3]> = tris
        .iter()
        .map(|t| [
            source.position(source.h_vert[t[0] as usize]),
            source.position(source.h_vert[t[1] as usize]),
            source.position(source.h_vert[t[2] as usize]),
        ])
        .collect();
    let on_surf = |p: Vec3| surface.iter().any(|t| point_triangle_distance(p, t) <= tolerance);
    vertices.iter().all(|&p| on_surf(p)) && on_surf(interior_point(result, face))
}

fn job_triangles(mesh: &EditMesh) -> Vec<Option<Vec<[i32; 3]>>> {
    let mut out = vec![None; mesh.face_high_water.max(0) as usize];
    for f in mesh.faces() {
        let halves = mesh.face_halves(f);
        let pts: Vec<Vec3> = halves.iter().map(|&h| mesh.position(mesh.h_vert[h as usize])).collect();
        if let Some(indices) = triangulate_loop(&pts) {
            out[f as usize] = Some(
                indices
                    .chunks_exact(3)
                    .map(|tri| [halves[tri[0]], halves[tri[1]], halves[tri[2]]])
                    .collect(),
            );
        }
    }
    out
}

fn corners_equal_mesh(mesh: &EditMesh, h: i32, k: i32) -> bool {
    for kind in CornerChannelKind::ALL {
        match (mesh.corner(kind, h), mesh.corner(kind, k)) {
            (None, None) => {}
            (Some(va), Some(vb)) => {
                if (0..va.len()).any(|i| (va[i] - vb[i]).abs() > VALUE_TOLERANCE as f32) {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

fn corners_linear(mesh: &EditMesh, prev: i32, at: i32, next: i32, t: f64) -> bool {
    for kind in CornerChannelKind::ALL {
        match (mesh.corner(kind, prev), mesh.corner(kind, at), mesh.corner(kind, next)) {
            (Some(va), Some(vm), Some(vb)) => {
                for i in 0..vm.len() {
                    let expected = (va[i] as f64) + ((vb[i] as f64) - (va[i] as f64)) * t;
                    if ((vm[i] as f64) - expected).abs() > VALUE_TOLERANCE {
                        return false;
                    }
                }
            }
            (_, Some(_), _) => return false,
            _ => {}
        }
    }
    true
}

fn region_loops(mesh: &EditMesh, faces: &BTreeSet<i32>) -> Option<Vec<Vec<i32>>> {
    let mut boundary: Vec<i32> = faces
        .iter()
        .flat_map(|&f| mesh.face_halves(f))
        .filter(|&h| {
            let tf = mesh.h_face[(h ^ 1) as usize];
            tf == NONE || !faces.contains(&tf)
        })
        .collect();
    boundary.sort_unstable();
    let is_boundary: BTreeSet<i32> = boundary.iter().copied().collect();
    let mut seen: BTreeSet<i32> = BTreeSet::new();
    let mut loops: Vec<Vec<i32>> = Vec::new();
    for &first in &boundary {
        if seen.contains(&first) {
            continue;
        }
        let mut path = Vec::new();
        let mut at: BTreeMap<i32, usize> = BTreeMap::new();
        let mut h = first;
        while !seen.contains(&h) {
            seen.insert(h);
            let v = mesh.h_vert[h as usize];
            if let Some(&earlier) = at.get(&v) {
                let lp: Vec<i32> = path.drain(earlier..).collect();
                for &g in &lp {
                    at.remove(&mesh.h_vert[g as usize]);
                }
                loops.push(lp);
            }
            at.insert(v, path.len());
            path.push(h);
            let mut g = mesh.h_next[h as usize];
            let mut guard = 0usize;
            while !is_boundary.contains(&g) {
                if guard > boundary.len() + faces.len() * 8 {
                    return None;
                }
                guard += 1;
                g = mesh.h_next[(g ^ 1) as usize];
            }
            h = g;
        }
        if h != first {
            return None;
        }
        loops.push(path);
    }
    Some(loops)
}

fn plane_axes(n: Vec3) -> (Vec3, Vec3) {
    let axes = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    let mut ranked: Vec<(usize, Vec3, f64)> = axes.iter().enumerate().map(|(i, &a)| (i, a, dot(a, n).abs())).collect();
    ranked.sort_by(|x, y| x.2.total_cmp(&y.2).then_with(|| x.0.cmp(&y.0)));
    let a = ranked[0].1;
    let d = dot(a, n);
    let e1 = normalize(sub(a, [n[0] * d, n[1] * d, n[2] * d]));
    (e1, normalize(cross(n, e1)))
}

fn bisect_subset(
    mesh: &mut EditMesh,
    point: Vec3,
    normal: Vec3,
    tolerance: f64,
    only: &BTreeSet<i32>,
) -> Result<Vec<(i32, Vec<i32>)>, BevelError> {
    let n = normalize(normal);
    let mut distance: BTreeMap<i32, f64> = BTreeMap::new();
    let mut crossing_edges: BTreeSet<i32> = BTreeSet::new();
    for &f in only {
        if !mesh.is_face_alive(f) {
            continue;
        }
        for v in mesh.face_vertices(f) {
            distance.entry(v).or_insert_with(|| {
                let d = dot(sub(mesh.position(v), point), n);
                if d.abs() <= tolerance { 0.0 } else { d }
            });
        }
    }
    for &f in only {
        if !mesh.is_face_alive(f) {
            continue;
        }
        for h in mesh.face_halves(f) {
            let e = h >> 1;
            let [a, b] = mesh.edge_vertices(e);
            if let (Some(&da), Some(&db)) = (distance.get(&a), distance.get(&b)) {
                if da * db < 0.0 {
                    crossing_edges.insert(e);
                }
            }
        }
    }
    let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
    let mut edge_split: BTreeMap<i32, (i32, f64)> = BTreeMap::new();
    for e in crossing_edges {
        let [a, b] = mesh.edge_vertices(e);
        let (da, db) = (distance[&a], distance[&b]);
        let t = da / (da - db);
        let pm = add(mesh.position(a), scale(sub(mesh.position(b), mesh.position(a)), t));
        let nv = mesh.add_vertex(pm[0], pm[1], pm[2]).map_err(kernel_err)?;
        parent.insert(nv, (a, b));
        distance.insert(nv, 0.0);
        edge_split.insert(e, (nv, t));
    }
    if edge_split.is_empty() {
        let any_span = only.iter().any(|&f| {
            mesh.is_face_alive(f) && {
                let vs = mesh.face_vertices(f);
                vs.iter().any(|v| distance.get(v).copied().unwrap_or(0.0) > 0.0)
                    && vs.iter().any(|v| distance.get(v).copied().unwrap_or(0.0) < 0.0)
            }
        });
        if !any_span {
            return Ok(Vec::new());
        }
    }

    let mut affected: BTreeSet<i32> = only.clone();
    for &e in edge_split.keys() {
        for side in 0..2 {
            let nf = mesh.h_face[(e * 2 + side) as usize];
            if nf != NONE {
                affected.insert(nf);
            }
        }
    }
    let mut rewrites = Vec::new();
    for f in affected {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let halves = mesh.face_halves(f);
        let mut ring = Vec::with_capacity(halves.len() + 2);
        let mut had_split = false;
        for &h in &halves {
            ring.push(CornerSource::from_corner(mesh.h_vert[h as usize], h));
            if let Some(&(v_mid, t_fwd)) = edge_split.get(&(h >> 1)) {
                had_split = true;
                let t = if (h & 1) == 0 { t_fwd } else { 1.0 - t_fwd };
                ring.push(CornerSource::from_interp(v_mid, h, mesh.h_next[h as usize], t));
            }
        }
        let spans = only.contains(&f)
            && ring.iter().any(|c| distance.get(&c.v).copied().unwrap_or(0.0) > 0.0)
            && ring.iter().any(|c| distance.get(&c.v).copied().unwrap_or(0.0) < 0.0);
        if spans {
            let zeros: Vec<usize> = ring
                .iter()
                .enumerate()
                .filter(|(_, c)| distance.get(&c.v).copied().unwrap_or(0.0) == 0.0)
                .map(|(i, _)| i)
                .collect();
            if zeros.len() == 2 {
                let (i0, i1) = (zeros[0], zeros[1]);
                let slice_loop = |from: usize, to: usize| {
                    let mut lp = Vec::new();
                    let mut idx = from;
                    loop {
                        lp.push(ring[idx].clone());
                        if idx == to {
                            break;
                        }
                        idx = (idx + 1) % ring.len();
                    }
                    lp
                };
                let (lp1, lp2) = (slice_loop(i0, i1), slice_loop(i1, i0));
                if lp1.len() >= 3 && lp2.len() >= 3 {
                    rewrites.push(FaceRewrite { face: f, loops: vec![lp1, lp2] });
                    continue;
                }
            }
        }
        if had_split {
            rewrites.push(FaceRewrite { face: f, loops: vec![ring] });
        }
    }
    if rewrites.is_empty() {
        return Ok(Vec::new());
    }
    let old_faces: Vec<i32> = rewrites.iter().map(|r| r.face).collect();
    let created = rewrite_faces_with_parent(mesh, &rewrites, &parent).map_err(kernel_err)?;
    Ok(old_faces.into_iter().zip(created).collect())
}

fn cut_holes(
    mesh: &mut EditMesh,
    faces: &[i32],
    source: &BTreeMap<i32, SourceKey>,
    sources: &[EditMesh; 2],
    tolerance: f64,
) -> Result<BTreeMap<i32, String>, BevelError> {
    let mut keys: BTreeMap<i32, String> = BTreeMap::new();
    let mut bucket: BTreeMap<String, BTreeSet<i32>> = BTreeMap::new();
    for &f in faces {
        let s = source[&f];
        let k = format!("{}:{}", s.operand, s.face);
        keys.insert(f, k.clone());
        bucket.entry(k).or_default().insert(f);
    }
    let names: Vec<String> = bucket.keys().cloned().collect();
    for k in names {
        let mut group = bucket.get(&k).cloned().unwrap_or_default();
        let Some(loops) = region_loops(mesh, &group) else { continue; };
        if loops.len() < 2 {
            continue;
        }
        let mut it = k.split(':');
        let op: usize = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        let sf: i32 = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        let src_pts: Vec<Vec3> = sources[op].face_vertices(sf).into_iter().map(|v| sources[op].position(v)).collect();
        let n = normalize(newell(&src_pts));
        let (e1, e2) = plane_axes(n);
        let span = |mesh: &EditMesh, axis: Vec3, halves: &[i32]| -> (f64, f64) {
            halves.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), &h| {
                let v = dot(mesh.position(mesh.h_vert[h as usize]), axis);
                (lo.min(v), hi.max(v))
            })
        };
        let all: Vec<i32> = loops.iter().flatten().copied().collect();
        let ((a1, b1), (a2, b2)) = (span(mesh, e1, &all), span(mesh, e2, &all));
        let across = if b1 - a1 >= b2 - a2 { e2 } else { e1 };
        let mut holes: Vec<(f64, f64)> = loops
            .iter()
            .filter(|lp| {
                let pts: Vec<Vec3> = lp.iter().map(|&h| mesh.position(mesh.h_vert[h as usize])).collect();
                dot(newell(&pts), n) < 0.0
            })
            .map(|lp| span(mesh, across, lp))
            .collect();
        holes.sort_by(|x, y| x.0.total_cmp(&y.0).then_with(|| x.1.total_cmp(&y.1)));
        let mut cuts = Vec::new();
        for (lo, hi) in holes {
            if !cuts.iter().any(|&c| c > lo + tolerance && c < hi - tolerance) {
                cuts.push((lo + hi) * 0.5);
            }
        }
        for &offset in &cuts {
            let rewritten = bisect_subset(mesh, scale(across, offset), across, tolerance, &group)?;
            let moved: Vec<(i32, String, bool, Vec<i32>)> = rewritten
                .into_iter()
                .filter_map(|(f, created)| Some((f, keys.get(&f)?.clone(), group.contains(&f), created)))
                .collect();
            for (f, from, _, _) in &moved {
                keys.remove(f);
                if let Some(b) = bucket.get_mut(from) {
                    b.remove(f);
                }
                group.remove(f);
            }
            for (_, from, in_group, created) in moved {
                for g in created {
                    keys.insert(g, from.clone());
                    bucket.entry(from.clone()).or_default().insert(g);
                    if in_group {
                        group.insert(g);
                    }
                }
            }
        }
        for &f in &group {
            let c = face_centroid(mesh, f);
            let sig: String = cuts.iter().map(|&o| if dot(c, across) > o { '+' } else { '-' }).collect();
            keys.insert(f, format!("{k}:{sig}"));
        }
    }
    Ok(keys)
}

fn merge_planar_by_key(
    mesh: &mut EditMesh,
    faces: &[i32],
    key_map: &BTreeMap<i32, String>,
    distance: f64,
) -> Result<(Vec<i32>, BTreeMap<i32, i32>, usize), BevelError> {
    let candidates: BTreeSet<i32> = faces.iter().copied().collect();
    let mut order: Vec<(i32, f64)> = faces
        .iter()
        .copied()
        .filter(|&f| mesh.is_face_alive(f))
        .map(|f| (f, face_area(mesh, f)))
        .collect();
    order.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut assigned: BTreeSet<i32> = BTreeSet::new();
    let mut groups: Vec<Vec<i32>> = Vec::new();
    for (seed, _) in order {
        if !assigned.insert(seed) {
            continue;
        }
        let (plane_n, plane_c, seed_key) = (face_normal(mesh, seed), face_centroid(mesh, seed), &key_map[&seed]);
        let mut group: BTreeSet<i32> = BTreeSet::from([seed]);
        let mut group_verts: BTreeSet<i32> = mesh.face_vertices(seed).into_iter().collect();
        let mut queue: VecDeque<i32> = VecDeque::new();
        let enqueue = |mesh: &EditMesh, f: i32, assigned: &BTreeSet<i32>, queue: &mut VecDeque<i32>| {
            for h in mesh.face_halves(f) {
                let nb = mesh.h_face[(h ^ 1) as usize];
                if nb != NONE && !assigned.contains(&nb) && candidates.contains(&nb) && key_map.get(&nb) == Some(seed_key) {
                    queue.push_back(nb);
                }
            }
        };
        enqueue(mesh, seed, &assigned, &mut queue);
        while let Some(g) = queue.pop_front() {
            if assigned.contains(&g) || group.contains(&g) || dot(face_normal(mesh, g), plane_n) <= 0.0 {
                continue;
            }
            let halves = mesh.face_halves(g);
            if !halves.iter().all(|&h| dot(sub(mesh.position(mesh.h_vert[h as usize]), plane_c), plane_n).abs() <= distance) {
                continue;
            }
            let shared: Vec<bool> = halves.iter().map(|&h| group.contains(&mesh.h_face[(h ^ 1) as usize])).collect();
            let runs = (0..shared.len()).filter(|&i| shared[i] && !shared[(i + shared.len() - 1) % shared.len()]).count();
            if runs != 1 || shared.iter().all(|&s| s) {
                continue;
            }
            let mut on_path: BTreeSet<i32> = BTreeSet::new();
            let mut edge_ok = true;
            for (i, &h) in halves.iter().enumerate() {
                if !shared[i] {
                    continue;
                }
                let twin = h ^ 1;
                if mesh.e_flags[(h >> 1) as usize] != 0
                    || !corners_equal_mesh(mesh, h, mesh.h_next[twin as usize])
                    || !corners_equal_mesh(mesh, mesh.h_next[h as usize], twin)
                {
                    edge_ok = false;
                    break;
                }
                on_path.insert(mesh.h_vert[h as usize]);
                on_path.insert(mesh.h_vert[twin as usize]);
            }
            if !edge_ok || halves.iter().any(|&h| {
                let v = mesh.h_vert[h as usize];
                !on_path.contains(&v) && group_verts.contains(&v)
            }) {
                continue;
            }
            group.insert(g);
            assigned.insert(g);
            group_verts.extend(halves.iter().map(|&h| mesh.h_vert[h as usize]));
            enqueue(mesh, g, &assigned, &mut queue);
        }
        groups.push(group.into_iter().collect());
    }

    let (mut rewrites, mut kept, mut merged) = (Vec::new(), Vec::new(), 0usize);
    let mut interior: HashSet<i32> = HashSet::new();
    for group in groups {
        if group.len() == 1 {
            kept.push(group[0]);
            continue;
        }
        let inside: BTreeSet<i32> = group.iter().copied().collect();
        let mut start_of: BTreeMap<i32, i32> = BTreeMap::new();
        for &f in &group {
            for h in mesh.face_halves(f) {
                if !inside.contains(&mesh.h_face[(h ^ 1) as usize])
                    && start_of.insert(mesh.h_vert[h as usize], h).is_some()
                {
                    return Err(BevelError {
                        code: "model-degenerate",
                        message: "every merged planar group has one boundary loop".to_string(),
                        detail_json: format!("{{\"faces\":{}}}", group.len()),
                        hint: None,
                    });
                }
            }
        }
        let Some(&first) = start_of.values().min() else { continue; };
        let mut lp = Vec::with_capacity(start_of.len());
        let mut h = first;
        while lp.len() <= start_of.len() {
            lp.push(CornerSource::from_corner(mesh.h_vert[h as usize], h));
            let Some(&nh) = start_of.get(&mesh.h_vert[mesh.h_next[h as usize] as usize]) else { break; };
            h = nh;
            if h == first {
                break;
            }
        }
        if lp.len() != start_of.len() || lp.len() < 3 {
            return Err(BevelError {
                code: "model-degenerate",
                message: "every merged planar group has one boundary loop".to_string(),
                detail_json: format!("{{\"faces\":{}}}", group.len()),
                hint: None,
            });
        }
        for &f in &group {
            interior.extend(mesh.face_vertices(f));
        }
        rewrites.push(FaceRewrite { face: group[0], loops: vec![lp] });
        for &f in &group[1..] {
            rewrites.push(FaceRewrite { face: f, loops: Vec::new() });
        }
        merged += 1;
    }

    let mut origin: BTreeMap<i32, i32> = kept.into_iter().map(|f| (f, f)).collect();
    if !rewrites.is_empty() {
        let created = rewrite_faces(mesh, &rewrites).map_err(kernel_err)?;
        for (i, rw) in rewrites.iter().enumerate() {
            if let Some(&g) = created[i].first() {
                origin.insert(g, rw.face);
            }
        }
        remove_isolated_vertices(mesh, interior);
    }
    remove_collinear_tracked(mesh, distance, &mut origin)?;
    let out_faces: Vec<i32> = origin.keys().copied().collect();
    Ok((out_faces, origin, merged))
}

fn remove_collinear_tracked(
    mesh: &mut EditMesh,
    distance: f64,
    origin: &mut BTreeMap<i32, i32>,
) -> Result<usize, BevelError> {
    let (mut removed, dist2) = (0usize, distance * distance);
    for _pass in 0..64 {
        let current: BTreeSet<i32> = origin.keys().copied().collect();
        let mut around: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
        for f in mesh.faces() {
            for h in mesh.face_halves(f) {
                around.entry(mesh.h_vert[h as usize]).or_default().push(h);
            }
        }
        let mut cand_verts: BTreeSet<i32> = BTreeSet::new();
        for &f in &current {
            cand_verts.extend(mesh.face_vertices(f));
        }
        let mut touched: BTreeSet<i32> = BTreeSet::new();
        let mut drops: BTreeMap<i32, BTreeSet<i32>> = BTreeMap::new();
        let mut joined: Vec<(i32, i32, u8)> = Vec::new();
        for v in cand_verts {
            if touched.contains(&v) {
                continue;
            }
            let Some(corners) = around.get(&v) else { continue; };
            if corners.is_empty()
                || corners.len() > 2
                || !corners.iter().all(|&h| current.contains(&mesh.h_face[h as usize]))
            {
                continue;
            }
            let mut neighbors: BTreeSet<i32> = BTreeSet::new();
            for &h in corners {
                neighbors.insert(mesh.h_vert[mesh.h_next[h as usize] as usize]);
                neighbors.insert(mesh.h_vert[mesh.h_prev[h as usize] as usize]);
            }
            if neighbors.len() != 2 {
                continue;
            }
            let mut it = neighbors.into_iter();
            let (a, b) = (it.next().unwrap(), it.next().unwrap());
            if touched.contains(&a) || touched.contains(&b) || mesh.find_half(a, b) != NONE {
                continue;
            }
            let (pa, pb, pv) = (mesh.position(a), mesh.position(b), mesh.position(v));
            let d = sub(pb, pa);
            let len2 = dot(d, d);
            if len2 == 0.0 {
                continue;
            }
            let t = dot(sub(pv, pa), d) / len2;
            if t <= 0.0 || t >= 1.0 {
                continue;
            }
            let off = sub(sub(pv, pa), [d[0] * t, d[1] * t, d[2] * t]);
            if dot(off, off) > dist2 {
                continue;
            }
            let (ha, hb) = (mesh.find_half(a, v), mesh.find_half(v, b));
            if ha == NONE || hb == NONE {
                continue;
            }
            let flags = mesh.e_flags[(ha >> 1) as usize];
            if flags != mesh.e_flags[(hb >> 1) as usize] {
                continue;
            }
            let fits = corners.iter().all(|&h| {
                let f = mesh.h_face[h as usize];
                if (mesh.f_len[f as usize] as usize).saturating_sub(drops.get(&f).map_or(0, |s| s.len())) <= 3 {
                    return false;
                }
                let (prev, next) = (mesh.h_prev[h as usize], mesh.h_next[h as usize]);
                corners_linear(mesh, prev, h, next, if mesh.h_vert[prev as usize] == a { t } else { 1.0 - t })
            });
            if !fits {
                continue;
            }
            for &h in corners {
                drops.entry(mesh.h_face[h as usize]).or_default().insert(v);
            }
            joined.push((a, b, flags));
            touched.extend([v, a, b]);
        }
        if drops.is_empty() {
            break;
        }
        let rewrites: Vec<FaceRewrite> = drops
            .iter()
            .map(|(&face, verts)| FaceRewrite {
                face,
                loops: vec![mesh
                    .face_halves(face)
                    .into_iter()
                    .filter_map(|h| {
                        let v = mesh.h_vert[h as usize];
                        (!verts.contains(&v)).then(|| CornerSource::from_corner(v, h))
                    })
                    .collect()],
            })
            .collect();
        let from: Vec<i32> = rewrites.iter().map(|rw| origin.get(&rw.face).copied().unwrap_or(rw.face)).collect();
        let created = rewrite_faces(mesh, &rewrites).map_err(kernel_err)?;
        for (a, b, flags) in joined {
            let h = mesh.find_half(a, b);
            if h != NONE {
                mesh.e_flags[(h >> 1) as usize] = flags;
            }
        }
        for rw in &rewrites {
            origin.remove(&rw.face);
        }
        for (i, list) in created.iter().enumerate() {
            if let Some(&g) = list.first() {
                origin.insert(g, from[i]);
            }
        }
        let dropped: BTreeSet<i32> = drops.values().flat_map(|s| s.iter().copied()).collect();
        for &v in &dropped {
            mesh.remove_vertex(v);
        }
        removed += dropped.len();
    }
    Ok(removed)
}

fn mark_cut_curve(mesh: &mut EditMesh, faces: &[i32], source: &BTreeMap<i32, SourceKey>) {
    for &g in faces {
        if !mesh.is_face_alive(g) {
            continue;
        }
        let Some(&sg) = source.get(&g) else { continue; };
        let ng = face_normal(mesh, g);
        for h in mesh.face_halves(g) {
            let twin = mesh.h_face[(h ^ 1) as usize];
            if let Some(&other) = source.get(&twin) {
                if other.operand != sg.operand && dot(ng, face_normal(mesh, twin)) <= CREASE_COS {
                    let eo = (h >> 1) as usize;
                    mesh.e_flags[eo] = merge_flags(mesh.e_flags[eo], EDGE_SHARP);
                }
            }
        }
    }
}

/// Full-contract exact BSP boolean union on two closed positive-volume meshes.
fn boolean_union_full(
    mesh: &mut EditMesh,
    operand: &EditMesh,
    tolerance: f64,
    work_budget: f64,
) -> Result<(), BevelError> {
    let floats_a: Vec<i32> = mesh.faces().into_iter().filter(|&f| (mesh.f_flags[f as usize] & FACE_FLOAT) != 0).collect();
    let floats_b: Vec<i32> = operand.faces().into_iter().filter(|&f| (operand.f_flags[f as usize] & FACE_FLOAT) != 0).collect();
    let mut passengers = Vec::new();
    let split_floats = |m: &EditMesh, fl: &[i32], pass: &mut Vec<EditMesh>| -> Result<EditMesh, BevelError> {
        if fl.is_empty() {
            return clone_mesh_full(m);
        }
        pass.push(extract_faces_full(m, fl)?);
        let drop: BTreeSet<i32> = fl.iter().copied().collect();
        let keep: Vec<i32> = m.faces().into_iter().filter(|f| !drop.contains(f)).collect();
        extract_faces_full(m, &keep)
    };
    if !floats_b.is_empty() && floats_b.len() == operand.face_count() {
        append_mesh_full(mesh, operand)?;
        return Ok(());
    }
    let a_mesh = split_floats(mesh, &floats_a, &mut passengers)?;
    let b_mesh = split_floats(operand, &floats_b, &mut passengers)?;

    for (which, solid, floats) in [("target", &a_mesh, &floats_a), ("operand", &b_mesh, &floats_b)] {
        if solid.face_count() == 0 && !floats.is_empty() {
            return Err(failed_precondition(
                format!("the {which} has a solid (non-floating) part to union"),
                format!("{{\"operand\":{},\"floatingFaces\":{}}}", json_escape(which), floats.len()),
                Some("only floating detail shells remain: unfloat them with m.markFloat(sel.all(), false), or join a solid first"),
            ));
        }
    }
    for (which, m) in [("target", &a_mesh), ("operand", &b_mesh)] {
        if m.face_count() == 0 {
            return Err(failed_precondition(
                format!("the {which} has faces"),
                format!("{{\"operand\":{}}}", json_escape(which)),
                None,
            ));
        }
        for e in m.edges() {
            if m.is_boundary_edge(e) {
                let [va, vb] = m.edge_vertices(e);
                return Err(failed_precondition(
                    format!("the {which} is a closed manifold (every edge has two faces)"),
                    format!("{{\"operand\":{},\"openEdge\":[{},{}]}}", json_escape(which), fmt_vec3(m.position(va)), fmt_vec3(m.position(vb))),
                    Some("close the openings first with m.fillHoles(sel.edges.meshBoundary()), then rerun the boolean"),
                ));
            }
        }
        let vol = faces_volume(m, &m.faces());
        if !(vol > 0.0) {
            return Err(failed_precondition(
                format!("the {which} encloses a positive volume (outward-facing)"),
                format!("{{\"operand\":{},\"volume\":{}}}", json_escape(which), fmt_f64(vol)),
                Some("flip inside-out components with m.orient(sel.all())"),
            ));
        }
    }
    if edge_components(&b_mesh).faces.len() >= 2 {
        if let Some(fault) = cavity_fault(&b_mesh, tolerance, work_budget).map_err(kernel_err)? {
            let kind_str = match fault.kind {
                CavityFaultKind::Flat => "flat",
                CavityFaultKind::Touching => "touching",
                CavityFaultKind::Orphan => "orphan",
                CavityFaultKind::Crossing => "crossing",
                CavityFaultKind::Nested => "nested",
            };
            return Err(failed_precondition(
                "every component of the operand is a solid or a cavity strictly inside exactly one solid (no nested, flat, orphan, touching or crossing shells)",
                format!("{{\"operand\":\"operand\",\"fault\":{},\"component\":{},\"faces\":{}}}", json_escape(kind_str), fault.component, fault.polygons),
                None,
            ));
        }
    }
    let a_parts = edge_components(&a_mesh);
    if a_parts.faces.len() >= 2 {
        let (contacts, _) = face_contacts(&a_mesh, CROSS_SCAN, tolerance, None);
        for c in contacts {
            if c.contact == Contact::Cross {
                let (ca, cb) = (a_parts.of[&c.faces[0]], a_parts.of[&c.faces[1]]);
                if ca != cb {
                    return Err(failed_precondition(
                        "the target components do not overlap each other (one boolean needs one solid)",
                        format!("{{\"operand\":\"target\",\"components\":[{ca},{cb}],\"faces\":[{},{}]}}", c.faces[0], c.faces[1]),
                        Some("union the overlapping target bodies first with m.union(...), then rerun the boolean"),
                    ));
                }
            }
        }
    }

    let job = run_boolean_job(&a_mesh, &b_mesh, BooleanJobOp::Union, tolerance, work_budget).map_err(kernel_err)?;
    let out_mesh = &job.outputs[0];
    if out_mesh.metrics.open_edges > 0 || out_mesh.metrics.non_manifold > 0 {
        return Err(BevelError {
            code: "model-partial",
            message: "the union result is a closed manifold within the operands' volume bounds".to_string(),
            detail_json: format!(
                "{{\"operation\":\"union\",\"status\":\"partial\",\"openEdges\":{},\"nonManifold\":{}}}",
                out_mesh.metrics.open_edges, out_mesh.metrics.non_manifold
            ),
            hint: Some("inspect detail.locations; the result is open, non-manifold or outside the volume bounds".to_string()),
        });
    }

    let sources = [a_mesh, b_mesh];
    let tris = [job_triangles(&sources[0]), job_triangles(&sources[1])];
    let mut next = EditMesh::new();
    for src in &sources {
        for name in &src.material_names { next.name_index_material(name); }
        for name in &src.tag_names { next.tag_index(name, true); }
        for name in src.label_names.iter().skip(1) { next.name_index_label(name); }
        for name in src.role_names.iter().skip(1) { next.name_index_role(name); }
    }
    let mut vertex_of: Vec<i32> = vec![NONE; out_mesh.mesh.vertex_high_water.max(0) as usize];
    for v in out_mesh.mesh.vertices() {
        let p = out_mesh.mesh.position(v);
        vertex_of[v as usize] = next.add_vertex(p[0], p[1], p[2]).map_err(kernel_err)?;
    }

    struct FlaggedEdge { a: Vec3, b: Vec3, flags: u8, lo: Vec3, hi: Vec3 }
    let mut flagged_cache: BTreeMap<(usize, i32), Vec<FlaggedEdge>> = BTreeMap::new();
    let mut written_faces = Vec::new();
    let mut source_map: BTreeMap<i32, SourceKey> = BTreeMap::new();
    for (idx, &r) in out_mesh.mesh.faces().iter().enumerate() {
        let (op_u8, sf, tri_idx) = out_mesh.provenance[idx];
        let op_idx = op_u8 as usize;
        let src = &sources[op_idx];
        let loop_verts: Vec<i32> = out_mesh.mesh.face_vertices(r).into_iter().map(|v| vertex_of[v as usize]).collect();
        let Ok(g) = next.add_face(&loop_verts, 0) else { continue; };
        written_faces.push(g);
        source_map.insert(g, SourceKey { operand: op_idx, face: sf });
        let mat_name = src.material_names.get(src.f_material[sf as usize].max(0) as usize).map(|s| s.as_str()).unwrap_or("Default");
        next.f_material[g as usize] = next.name_index_material(mat_name);
        let lbl = src.f_label[sf as usize];
        if lbl != 0 {
            if let Some(name) = src.label_names.get(lbl as usize) {
                next.f_label[g as usize] = next.name_index_label(name);
            }
            if let Some(rname) = src.role_names.get(src.f_role[sf as usize].max(0) as usize) {
                if !rname.is_empty() {
                    next.f_role[g as usize] = next.name_index_role(rname);
                }
            }
        }
        next.f_flags[g as usize] = src.f_flags[sf as usize];
        for (ti, tname) in src.tag_names.iter().enumerate() {
            if src.has_tag(sf, ti as i32) {
                let dst_ti = next.tag_index(tname, true);
                next.add_tag(g, dst_ti);
            }
        }
        let halves = next.face_halves(g);
        let (lo, hi) = bounds_from_iter(halves.iter().map(|&h| next.position(next.h_vert[h as usize])));
        let flagged = flagged_cache.entry((op_idx, sf)).or_insert_with(|| {
            src.face_halves(sf)
                .into_iter()
                .filter_map(|sh| {
                    let flags = src.e_flags[(sh >> 1) as usize];
                    if flags == 0 {
                        return None;
                    }
                    let pa = src.position(src.h_vert[sh as usize]);
                    let pb = src.position(src.h_vert[src.h_next[sh as usize] as usize]);
                    let pad = 2.0 * (tolerance + 1e-9 * ((pb[0] - pa[0]).abs() + (pb[1] - pa[1]).abs() + (pb[2] - pa[2]).abs()));
                    Some(FlaggedEdge {
                        a: pa,
                        b: pb,
                        flags,
                        lo: [pa[0].min(pb[0]) - pad, pa[1].min(pb[1]) - pad, pa[2].min(pb[2]) - pad],
                        hi: [pa[0].max(pb[0]) + pad, pa[1].max(pb[1]) + pad, pa[2].max(pb[2]) + pad],
                    })
                })
                .collect()
        });
        let tri_halves = tris[op_idx].get(sf as usize).and_then(|o| o.as_ref()).and_then(|v| v.get(tri_idx as usize)).copied();
        for &h in &halves {
            let p = next.position(next.h_vert[h as usize]);
            let q = next.position(next.h_vert[next.h_next[h as usize] as usize]);
            if let Some(th) = tri_halves {
                let w = barycentric(
                    p,
                    src.position(src.h_vert[th[0] as usize]),
                    src.position(src.h_vert[th[1] as usize]),
                    src.position(src.h_vert[th[2] as usize]),
                );
                for kind in CornerChannelKind::ALL {
                    if src.channels[kind as usize].is_none() {
                        continue;
                    }
                    let (Some(v0), Some(v1), Some(v2)) = (src.corner(kind, th[0]), src.corner(kind, th[1]), src.corner(kind, th[2])) else {
                        continue;
                    };
                    let mut val = [0.0f32; 4];
                    for d in 0..kind.dim() {
                        val[d] = ((v0[d] as f64) * w[0] + (v1[d] as f64) * w[1] + (v2[d] as f64) * w[2]) as f32;
                    }
                    next.set_corner(kind, h, &val[..kind.dim()]);
                }
            }
            for fe in flagged.iter() {
                if (0..3).all(|k| fe.lo[k] <= hi[k] && fe.hi[k] >= lo[k])
                    && on_segment(p, fe.a, fe.b, tolerance)
                    && on_segment(q, fe.a, fe.b, tolerance)
                {
                    let eo = (h >> 1) as usize;
                    next.e_flags[eo] = merge_flags(next.e_flags[eo], fe.flags);
                }
            }
        }
    }
    mark_cut_curve(&mut next, &written_faces, &source_map);

    let mut keys = cut_holes(&mut next, &written_faces, &source_map, &sources, tolerance)?;
    let mut current: Vec<i32> = keys.keys().copied().collect();
    for _ in 0..4 {
        let (next_faces, origin, merged_count) = merge_planar_by_key(&mut next, &current, &keys, tolerance * 10.0)?;
        keys = origin.into_iter().filter_map(|(f, from)| Some((f, keys.get(&from)?.clone()))).collect();
        current = next_faces;
        if merged_count == 0 {
            break;
        }
    }

    let ((min_a, max_a), (min_b, max_b)) = (vertex_bounds(&sources[0]), vertex_bounds(&sources[1]));
    let umin = [min_a[0].min(min_b[0]), min_a[1].min(min_b[1]), min_a[2].min(min_b[2])];
    let umax = [max_a[0].max(max_b[0]), max_a[1].max(max_b[1]), max_a[2].max(max_b[2])];
    let diag = length(sub(umax, umin));
    let sliver_cap = SLIVER_SIZE * diag;

    let mut source_final: BTreeMap<i32, SourceKey> = keys
        .iter()
        .map(|(&f, k)| {
            let mut it = k.split(':');
            let operand = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
            let face = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
            (f, SourceKey { operand, face })
        })
        .collect();

    let mut sliver_candidates = Vec::new();
    let mut max_lim = 4.0 * tolerance;
    for &f in &current {
        let Some(&sk) = source_final.get(&f) else { continue; };
        let src_pts: Vec<Vec3> = sources[sk.operand].face_vertices(sk.face).into_iter().map(|v| sources[sk.operand].position(v)).collect();
        let limit = (4.0 * tolerance).max(sliver_cap.min(SLIVER_SHARE * loop_width(&src_pts)));
        let pts: Vec<Vec3> = next.face_vertices(f).into_iter().map(|v| next.position(v)).collect();
        if loop_width(&pts) <= limit {
            sliver_candidates.push(f);
            max_lim = max_lim.max(limit);
        }
    }
    if !sliver_candidates.is_empty() {
        let before_sliv: BTreeSet<i32> = next.faces().into_iter().collect();
        let rep = cleanup_slivers_report(&mut next, &sliver_candidates, max_lim, tolerance).map_err(kernel_err)?;
        if rep.changed > 0 {
            current = next.faces();
            for &f in &current {
                if source_final.contains_key(&f) && before_sliv.contains(&f) {
                    continue;
                }
                'outer: for op_idx in 0..2 {
                    for sf in sources[op_idx].faces() {
                        if on_source_face(&next, f, &sources[op_idx], sf, tris[op_idx].get(sf as usize).and_then(|o| o.as_ref()), tolerance * 10.0) {
                            source_final.insert(f, SourceKey { operand: op_idx, face: sf });
                            break 'outer;
                        }
                    }
                }
            }
            mark_cut_curve(&mut next, &current, &source_final);
        }
    }

    let unmapped = current
        .iter()
        .filter(|&&f| {
            source_final.get(&f).map_or(true, |sk| {
                !on_source_face(&next, f, &sources[sk.operand], sk.face, tris[sk.operand].get(sk.face as usize).and_then(|o| o.as_ref()), tolerance * 10.0)
            })
        })
        .count();
    let vol_a = faces_volume(&sources[0], &sources[0].faces());
    let vol_b = faces_volume(&sources[1], &sources[1].faces());
    let slack = tolerance * (faces_area(&sources[0], &sources[0].faces()) + faces_area(&sources[1], &sources[1].faces()));
    let result_vol = faces_volume(&next, &current);
    let volume_bad = result_vol < vol_a.max(vol_b) - slack || result_vol > vol_a + vol_b + slack;

    if !volume_bad {
        let stray_slack = STRAY_REACH * diag;
        for v in next.vertices() {
            let p = next.position(v);
            if (0..3).any(|k| p[k] < umin[k] - stray_slack || p[k] > umax[k] + stray_slack) {
                return Err(BevelError {
                    code: "model-internal",
                    message: "every result vertex lies within the operand bounds".to_string(),
                    detail_json: format!("{{\"guard\":\"locality\",\"operation\":\"union\",\"vertex\":{}}}", fmt_vec3(p)),
                    hint: None,
                });
            }
        }
    }
    let has_open = next.edges().into_iter().any(|e| next.is_boundary_edge(e));
    if volume_bad || has_open || unmapped > 0 {
        let broken = volume_bad || has_open;
        return Err(BevelError {
            code: "model-partial",
            message: if broken {
                "the union result is a closed manifold within the operands' volume bounds".to_string()
            } else {
                "the union result is a closed manifold whose faces all map to their sources".to_string()
            },
            detail_json: format!(
                "{{\"operation\":\"union\",\"status\":\"partial\",\"volumeBad\":{volume_bad},\"openEdges\":{has_open},\"unmapped\":{unmapped}}}"
            ),
            hint: Some("inspect detail.locations; adjust the operands (coplanar or touching geometry is the usual cause)".to_string()),
        });
    }

    for p in passengers {
        append_mesh_full(&mut next, &p)?;
    }
    *mesh = next;
    Ok(())
}

// ============================================================================================
// Voxel Union Rebuild & Part Union Orchestrator
// ============================================================================================

fn voxel_rebuild_union(cluster: &mut EditMesh, voxel_size: f64, work_budget: f64) -> Result<LowpolyLost, BevelError> {
    if !(voxel_size.is_finite() && voxel_size > 0.0) {
        return Err(invalid_arg("voxelSize is a finite length > 0", format!("{{\"voxelSize\":{}}}", fmt_f64(voxel_size))));
    }
    let before = census(cluster);
    let source = compact_edit_mesh(cluster).mesh;
    let src_faces = source.faces();
    let field = build_voxel_field(
        &source,
        &src_faces,
        &VoxelFieldOptions {
            voxel_size,
            band: 2,
            sign: VoxelSign::Winding,
            is_union: true,
            radius: 0.0,
            margin: 0.0,
            work_budget,
        },
    )
    .map_err(kernel_err)?;
    let surf = surface_nets_full(
        &field.grid,
        Some((&source, &src_faces)),
        &VoxelSurfaceOptions { iso: 0.0, smooth: 0, sharp: true, work_budget },
        Attribution::default(),
    )
    .map_err(kernel_err)?;

    if surf.mesh.face_count() == 0 {
        return Err(BevelError {
            code: "model-op-no-effect",
            message: "voxel.union extracts a non-empty iso surface".to_string(),
            detail_json: "{}".to_string(),
            hint: Some("no grid sample lies inside at this level: lower voxelSize".to_string()),
        });
    }
    if surf.mesh.edges().into_iter().any(|e| surf.mesh.is_boundary_edge(e)) {
        return Err(BevelError {
            code: "model-degenerate",
            message: "voxel.union returns a closed surface".to_string(),
            detail_json: "{}".to_string(),
            hint: None,
        });
    }

    let mut rebuilt = EditMesh::new();
    let tag_of: Vec<i32> = source.tag_names.iter().map(|n| rebuilt.tag_index(n, true)).collect();
    let mut v_map = vec![NONE; surf.mesh.vertex_high_water.max(0) as usize];
    for v in surf.mesh.vertices() {
        let p = surf.mesh.position(v);
        v_map[v as usize] = rebuilt.add_vertex(p[0], p[1], p[2]).map_err(kernel_err)?;
    }
    for f in surf.mesh.faces() {
        let from = surf.source_faces.get(f as usize).copied().unwrap_or(-1);
        let known = from >= 0 && source.is_face_alive(from);
        let mat_id = if known {
            let name = source.material_names.get(source.f_material[from as usize].max(0) as usize).map(|s| s.as_str()).unwrap_or("Default");
            rebuilt.name_index_material(name)
        } else {
            0
        };
        let verts: Vec<i32> = surf.mesh.face_vertices(f).into_iter().map(|v| v_map[v as usize]).collect();
        let g = rebuilt.add_face(&verts, mat_id).map_err(kernel_err)?;
        rebuilt.f_label[g as usize] = 0;
        rebuilt.f_role[g as usize] = 0;
        rebuilt.f_flags[g as usize] = 0;
        if known {
            for (t, &dst_t) in tag_of.iter().enumerate() {
                if source.has_tag(from, t as i32) {
                    rebuilt.add_tag(g, dst_t);
                }
            }
        }
    }
    let loss = voxel_loss(&before, &rebuilt);
    *cluster = rebuilt;
    Ok(loss)
}

struct UnionOutcome {
    union: LowpolyUnionKind,
    exact_error: Option<String>,
    voxel_size: Option<f64>,
    clusters: Option<usize>,
    lost: Option<LowpolyLost>,
}

impl UnionOutcome {
    fn none() -> Self {
        Self { union: LowpolyUnionKind::None, exact_error: None, voxel_size: None, clusters: None, lost: None }
    }
}

fn union_parts(work: &mut EditMesh, parts: &[Vec<i32>], options: &LowpolyFullOptions) -> Result<UnionOutcome, BevelError> {
    if options.union.mode == LowpolyUnionMode::None || parts.len() < 2 {
        return Ok(UnionOutcome::none());
    }
    let mode = options.union.mode;
    let mut exact_error: Option<String> = None;
    let mut running: Option<EditMesh> = None;
    let mut stuck: Vec<Vec<i32>> = Vec::new();

    if mode != LowpolyUnionMode::Voxel {
        let mut cur = extract_faces_full(work, &parts[0])?;
        let mut deferred: Vec<(Vec<i32>, BevelError)> = Vec::new();
        for part in &parts[1..] {
            let other = extract_faces_full(work, part)?;
            if let Err(err) = boolean_union_full(&mut cur, &other, options.tolerance, options.work_budget) {
                deferred.push((part.clone(), err));
            }
        }
        let retry = std::mem::take(&mut deferred);
        for (part, _) in retry {
            let other = extract_faces_full(work, &part)?;
            if let Err(err) = boolean_union_full(&mut cur, &other, options.tolerance, options.work_budget) {
                deferred.push((part, err));
            }
        }
        for (_, err) in &deferred {
            let recoverable = err.code == "model-partial" || err.code == "model-precondition";
            if mode == LowpolyUnionMode::Exact || !recoverable {
                return Err(err.clone());
            }
            if exact_error.is_none() {
                exact_error = Some(err.code.to_string());
            }
        }
        if deferred.is_empty() {
            *work = cur;
            return Ok(UnionOutcome { union: LowpolyUnionKind::Exact, exact_error: None, voxel_size: None, clusters: None, lost: None });
        }
        stuck = deferred.into_iter().map(|(p, _)| p).collect();
        running = Some(cur);
    }

    let Some(mut cur) = running else {
        let all_faces = work.faces();
        let sized = options.union.voxel_size.unwrap_or_else(|| default_voxel_size(work, &vertex_components(work, &all_faces)));
        let loss = voxel_rebuild_union(work, sized, options.work_budget)?;
        return Ok(UnionOutcome { union: LowpolyUnionKind::Voxel, exact_error: None, voxel_size: Some(sized), clusters: None, lost: Some(loss) });
    };

    let size = options.union.voxel_size.unwrap_or_else(|| default_voxel_size(work, parts));
    let mut lost: Option<LowpolyLost> = None;
    let mut clusters = 0usize;
    for part in stuck {
        let p_box = face_bounds(work, &part);
        let mut touched_faces = Vec::new();
        let mut touched_set: BTreeSet<i32> = BTreeSet::new();
        for c in vertex_components(&cur, &cur.faces()) {
            if bounds_overlap(face_bounds(&cur, &c), p_box, size) {
                for &f in &c {
                    touched_set.insert(f);
                    touched_faces.push(f);
                }
            }
        }
        let rest: Vec<i32> = cur.faces().into_iter().filter(|f| !touched_set.contains(f)).collect();
        let mut cluster = extract_faces_full(work, &part)?;
        if !touched_faces.is_empty() {
            append_mesh_full(&mut cluster, &extract_faces_full(&cur, &touched_faces)?)?;
        }
        let loss = voxel_rebuild_union(&mut cluster, size, options.work_budget)?;
        lost = Some(sum_lost(lost, loss));
        let mut next = extract_faces_full(&cur, &rest)?;
        append_mesh_full(&mut next, &cluster)?;
        cur = next;
        clusters += 1;
    }
    *work = cur;
    Ok(UnionOutcome { union: LowpolyUnionKind::Mixed, exact_error, voxel_size: Some(size), clusters: Some(clusters), lost })
}

// ============================================================================================
// Simplify + Tiling + Quads + Slivers + Auto-UV + Form Filter
// ============================================================================================

fn format_simplify_info(target_faces: usize, max_error: Option<f64>, m: &RemeshJobMetrics) -> String {
    let mut me = vec![
        format!("\"trianglesBefore\":{}", m.triangles_before),
        format!("\"trianglesAfter\":{}", m.triangles_after),
    ];
    if let Some(v) = m.collapses { me.push(format!("\"collapses\":{v}")); }
    if let Some(v) = m.blocked_collapses { me.push(format!("\"blockedCollapses\":{v}")); }
    if let Some(v) = m.clearance_blocked { me.push(format!("\"clearanceBlocked\":{v}")); }
    if let Some(v) = m.last_collapse_error { me.push(format!("\"lastCollapseError\":{}", fmt_f64(v))); }
    if let Some(v) = m.stopped_by_max_error { me.push(format!("\"stoppedByMaxError\":{}", usize::from(v))); }
    me.push(format!("\"hausdorff\":{}", fmt_f64(m.hausdorff)));
    me.push(format!("\"hausdorffMean\":{}", fmt_f64(m.hausdorff_mean)));
    me.push(format!("\"hausdorffRelative\":{}", fmt_f64(m.hausdorff_relative)));
    if let Some(v) = m.volume_before { me.push(format!("\"volumeBefore\":{}", fmt_f64(v))); }
    if let Some(v) = m.volume_after { me.push(format!("\"volumeAfter\":{}", fmt_f64(v))); }
    if let Some(v) = m.volume_change { me.push(format!("\"volumeChange\":{}", fmt_f64(v))); }
    let mut fields = vec![
        "\"quadric\":\"volume\"".to_string(),
        "\"constraints\":{\"boundary\":\"slide\",\"sharp\":\"slide\",\"label\":\"slide\",\"seam\":\"slide\",\"material\":\"slide\"}".to_string(),
        format!("\"targetFaces\":{target_faces}"),
    ];
    if let Some(err) = max_error { fields.push(format!("\"maxError\":{}", fmt_f64(err))); }
    fields.push("\"backend\":\"rust\"".to_string());
    fields.push("\"backendIdentity\":\"forgeax-modeling-kernel\"".to_string());
    fields.push("\"quality\":\"exact\"".to_string());
    fields.push(format!("\"metrics\":{{{}}}", me.join(",")));
    format!("{{{}}}", fields.join(","))
}

fn label_identity_set(mesh: &EditMesh, faces: &[i32]) -> BTreeSet<String> {
    faces
        .iter()
        .map(|&f| {
            let l = mesh.label_names.get(mesh.f_label[f as usize].max(0) as usize).map(|s| s.as_str()).unwrap_or("");
            let r = mesh.role_names.get(mesh.f_role[f as usize].max(0) as usize).map(|s| s.as_str()).unwrap_or("");
            format!("{l}/{r}")
        })
        .collect()
}

fn simplify_shell(
    work: &mut EditMesh,
    target_faces: usize,
    hard_angle: f64,
    weight: f64,
    options: &LowpolyFullOptions,
    inner: &mut Vec<LowpolyDiagnostic>,
    last_simplify_json: &mut String,
) -> Result<Option<LowpolySlivers>, BevelError> {
    let limit = cos((hard_angle * std::f64::consts::PI) / 180.0);
    for e in work.edges() {
        let (a, b) = (work.h_face[(e * 2) as usize], work.h_face[(e * 2 + 1) as usize]);
        if a != NONE && b != NONE && dot(face_normal(work, a), face_normal(work, b)) < limit - 1e-12 {
            work.e_flags[e as usize] = merge_flags(work.e_flags[e as usize], EDGE_SHARP);
        }
    }

    let ext = extents(work);
    let scale = hypot3(ext[0], ext[1], ext[2]);
    let default_constraints = RemeshJobConstraints {
        boundary: RemeshConstraintLevel::Slide,
        sharp: RemeshConstraintLevel::Slide,
        label: RemeshConstraintLevel::Slide,
        seam: RemeshConstraintLevel::Slide,
        material: RemeshConstraintLevel::Slide,
    };

    if triangle_count(work) > target_faces {
        let work_canon = compact_edit_mesh(work).mesh;
        let before_ids = label_identity_set(&work_canon, &work_canon.faces());
        let sim = run_remesh_job(
            &work_canon,
            &RemeshJobParams {
                operation: RemeshJobOp::Simplify,
                faces: None,
                constraints: default_constraints,
                quadric: RemeshQuadricKind::Volume,
                target_faces: Some(target_faces),
                max_error: options.max_error,
                clearance: None,
                max_aspect: None,
                max_valence: None,
                silhouette_eyes: options.silhouette_eyes.clone(),
                silhouette_weight: (!options.silhouette_eyes.is_empty()).then_some(weight),
                target_edge_length: None,
                adaptive: None,
                iterations: None,
                smoothing: None,
                direction: None,
            },
            options.work_budget,
        )
        .map_err(kernel_err)?;

        let m = &sim.metrics;
        let out_faces = sim.mesh.faces();
        let unmapped = if sim.provenance.len() != out_faces.len() {
            out_faces.len()
        } else {
            sim.provenance.iter().filter(|&&s| s < 0).count()
        };
        if unmapped > 0 || !sim.locations.is_empty() {
            return Err(BevelError {
                code: "model-op-no-effect",
                message: "every remeshed face maps back to an input face and the result is manifold".to_string(),
                detail_json: format!("{{\"unmappedFaces\":{unmapped}}}"),
                hint: None,
            });
        }
        let after_ids = label_identity_set(&sim.mesh, &out_faces);
        let lost_labels: Vec<String> = before_ids.difference(&after_ids).map(|s| json_escape(s)).collect();
        if !lost_labels.is_empty() {
            return Err(BevelError {
                code: "model-op-no-effect",
                message: "every label and role of the processed faces survives".to_string(),
                detail_json: format!("{{\"lost\":[{}]}}", lost_labels.join(",")),
                hint: Some("raise targetFaces / lower targetEdgeLength, or pin the label borders".to_string()),
            });
        }
        if m.collapses.unwrap_or(0) == 0 {
            return Err(BevelError {
                code: "model-op-no-effect",
                message: "simplify collapses at least one edge".to_string(),
                detail_json: format!(
                    "{{\"triangles\":{},\"targetFaces\":{},\"blockedCollapses\":{}}}",
                    m.triangles_before, target_faces, m.blocked_collapses.unwrap_or(0)
                ),
                hint: Some("lower targetFaces, raise maxError, or relax preserve".to_string()),
            });
        }
        if m.triangles_after > target_faces {
            let reason = if m.stopped_by_max_error == Some(true) {
                "maxError"
            } else if m.clearance_blocked.unwrap_or(0) > 0 {
                "constraints, normal-flip and clearance checks"
            } else {
                "constraints and normal-flip checks"
            };
            inner.push(LowpolyDiagnostic {
                severity: "warn",
                message: format!("simplify stopped at {} triangles above targetFaces {}: {} blocked further collapses", m.triangles_after, target_faces, reason),
                detail_json: format!("{{\"trianglesAfter\":{},\"blockedCollapses\":{}}}", m.triangles_after, m.blocked_collapses.unwrap_or(0)),
            });
        }
        if let Some(me) = options.max_error {
            if m.hausdorff > 2.0 * me {
                inner.push(LowpolyDiagnostic {
                    severity: "warn",
                    message: format!("the simplified surface deviates {} m (Hausdorff), more than twice maxError", m.hausdorff),
                    detail_json: format!("{{\"hausdorff\":{},\"maxError\":{}}}", fmt_f64(m.hausdorff), fmt_f64(me)),
                });
            }
        } else if m.hausdorff_relative > SIMPLIFY_RELATIVE_DEVIATION {
            inner.push(LowpolyDiagnostic {
                severity: "warn",
                message: format!("the simplified surface deviates {:.3} m (Hausdorff), {:.1}% of the bounding diagonal", m.hausdorff, m.hausdorff_relative * 100.0),
                detail_json: format!("{{\"hausdorff\":{},\"hausdorffRelative\":{},\"limit\":{}}}", fmt_f64(m.hausdorff), fmt_f64(m.hausdorff_relative), fmt_f64(SIMPLIFY_RELATIVE_DEVIATION)),
            });
        }
        if let Some(change) = m.volume_change {
            if change.abs() > 0.02 {
                inner.push(LowpolyDiagnostic {
                    severity: "warn",
                    message: format!("simplify changed the enclosed volume by {:.1}%", change * 100.0),
                    detail_json: format!("{{\"volumeBefore\":{},\"volumeAfter\":{}}}", fmt_f64(m.volume_before.unwrap_or(0.0)), fmt_f64(m.volume_after.unwrap_or(0.0))),
                });
            }
        }
        *last_simplify_json = format_simplify_info(target_faces, options.max_error, m);
        *work = sim.mesh;
    }

    if let Some(q_opts) = options.quads {
        if scale > 0.0 {
            let tile_canon = compact_edit_mesh(work).mesh;
            let tiled = run_remesh_job(
                &tile_canon,
                &RemeshJobParams {
                    operation: RemeshJobOp::Tiling,
                    faces: None,
                    constraints: default_constraints,
                    quadric: RemeshQuadricKind::Volume,
                    target_faces: None,
                    max_error: Some(TILING_ERROR * scale),
                    clearance: None,
                    max_aspect: Some(5.0),
                    max_valence: None,
                    silhouette_eyes: Vec::new(),
                    silhouette_weight: None,
                    target_edge_length: None,
                    adaptive: None,
                    iterations: Some(10),
                    smoothing: None,
                    direction: None,
                },
                options.work_budget,
            )
            .map_err(kernel_err)?;
            let changes = tiled.metrics.flips.unwrap_or(0) + tiled.metrics.collapses.unwrap_or(0);
            if changes > 0 && tiled.locations.is_empty() {
                if let Some(change) = tiled.metrics.volume_change {
                    if change.abs() > 0.02 {
                        inner.push(LowpolyDiagnostic {
                            severity: "warn",
                            message: format!("cleanup.tiling changed the enclosed volume by {:.1}%", change * 100.0),
                            detail_json: format!("{{\"volumeBefore\":{},\"volumeAfter\":{}}}", fmt_f64(tiled.metrics.volume_before.unwrap_or(0.0)), fmt_f64(tiled.metrics.volume_after.unwrap_or(0.0))),
                        });
                    }
                }
                *work = tiled.mesh;
            }
        }
        let cur_faces = work.faces();
        let _ = cleanup_quads_report(work, &cur_faces, q_opts.max_angle, q_opts.max_planarity).map_err(kernel_err)?;
    }

    match options.slivers {
        None => Ok(None),
        Some(width) => Ok(Some(clear_slivers(work, width, options.tolerance)?)),
    }
}

fn apply_corner_uvs_bytes(mesh: &mut EditMesh, channel: CornerChannelKind, bytes: &[u8]) -> Result<(), BevelError> {
    let mut off = 0usize;
    for f in mesh.faces() {
        for h in mesh.face_halves(f) {
            if off + 8 > bytes.len() {
                return Err(BevelError { code: "model-internal", message: "corner UV buffer truncated".to_string(), detail_json: "{}".to_string(), hint: None });
            }
            let u = f32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]);
            let v = f32::from_le_bytes([bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]]);
            mesh.set_corner(channel, h, &[u, v]);
            off += 8;
        }
    }
    Ok(())
}

fn auto_uv_full(work: &mut EditMesh, uv_opts: &LowpolyUvOptions, work_budget: f64) -> Result<(), BevelError> {
    if uv_opts.resolution < 1 || uv_opts.resolution > 65536 {
        return Err(invalid_arg("resolution is an integer in [1, 65536]", format!("{{\"resolution\":{}}}", uv_opts.resolution)));
    }
    if uv_opts.padding > uv_opts.resolution / 2 {
        return Err(invalid_arg("padding is at most resolution / 2", format!("{{\"padding\":{},\"resolution\":{}}}", uv_opts.padding, uv_opts.resolution)));
    }
    *work = compact_edit_mesh(work).mesh;
    let hard_flags = EDGE_SEAM | EDGE_SHARP;
    let mut chart_src = clone_mesh_full(work)?;
    for e in chart_src.edges() {
        chart_src.e_flags[e as usize] = if (chart_src.e_flags[e as usize] & hard_flags) != 0 { EDGE_SEAM } else { 0 };
    }
    let chart_bytes = encode_fxem(&chart_src, &FxemNames::from_mesh(&chart_src));
    let mut budget = WorkBudget::new(work_budget);
    let charted = run_chart_job_full(
        &chart_bytes,
        &ChartJobParams {
            max_charts: uv_opts.max_charts,
            max_distortion: uv_opts.max_distortion,
            max_normal_deviation: uv_opts.max_normal_deviation,
        },
        &mut budget,
    )?;

    let mut unwrap_mesh = decode_fxem(&chart_bytes)?;
    for e in unwrap_mesh.edges() {
        if charted.cuts.get(e as usize).copied().unwrap_or(0) == 1 {
            unwrap_mesh.e_flags[e as usize] |= EDGE_SEAM;
        }
    }
    let unwrap_bytes = encode_fxem(&unwrap_mesh, &FxemNames::from_mesh(&unwrap_mesh));
    let unwrapped = run_unwrap_job_full(
        &unwrap_bytes,
        &UnwrapJobParams {
            method: uv_opts.method,
            pins: PinMode::Boundary,
            tolerance: 1e-6,
            max_iterations: None,
            start_expmap: true,
            refine_slim: uv_opts.refine_slim,
        },
        &mut budget,
    )?;

    let mut pack_mesh = decode_fxem(&unwrap_bytes)?;
    apply_corner_uvs_bytes(&mut pack_mesh, CornerChannelKind::Uv0, &unwrapped.corner_uvs)?;
    let pack_bytes = encode_fxem(&pack_mesh, &FxemNames::from_mesh(&pack_mesh));
    let pack_params = match &uv_opts.pack {
        Some(p) => {
            let mut copy = p.clone();
            copy.resolution = uv_opts.resolution;
            copy.padding = uv_opts.padding;
            copy
        }
        None => PackJobParams {
            resolution: uv_opts.resolution,
            padding: uv_opts.padding,
            rotate: true,
            normalize: true,
            method: PackMethod::Skyline,
            rotate_step: 90,
            stack: PackStack::None,
            mirror_tolerance: None,
            orient: PackOrient::Minimal,
            snap: false,
            groups: None,
            fill: None,
            tiles: None,
            priority: None,
            density: None,
        },
    };
    let packed = run_pack_job_full(&[&pack_bytes], &pack_params, &mut budget)?;
    let packed_uvs = packed.outputs.first().ok_or_else(|| BevelError {
        code: "model-internal",
        message: "uv.pack returned no output buffer".to_string(),
        detail_json: "{}".to_string(),
        hint: None,
    })?;
    apply_corner_uvs_bytes(work, uv_opts.channel, packed_uvs)?;

    let mut crossing = 0usize;
    for e in work.edges() {
        if (work.e_flags[e as usize] & hard_flags) == 0 {
            continue;
        }
        let (h, t) = (e * 2, (e * 2) ^ 1);
        if work.h_face[h as usize] == NONE || work.h_face[t as usize] == NONE {
            continue;
        }
        let same = |a: i32, b: i32| match (work.corner(uv_opts.channel, a), work.corner(uv_opts.channel, b)) {
            (Some(ua), Some(ub)) => (ua[0] - ub[0]).abs() <= VALUE_TOLERANCE as f32 && (ua[1] - ub[1]).abs() <= VALUE_TOLERANCE as f32,
            _ => false,
        };
        if same(h, work.h_next[t as usize]) && same(work.h_next[h as usize], t) {
            crossing += 1;
        }
    }
    if crossing > 0 {
        return Err(BevelError {
            code: "model-op-no-effect",
            message: "uv.auto cuts every hard edge".to_string(),
            detail_json: format!("{{\"edges\":{crossing}}}"),
            hint: Some("report this mesh: a chart crossed a hard edge".to_string()),
        });
    }
    Ok(())
}

fn form_parts(mesh: &EditMesh, faces: &[i32], diagnostics: &mut Vec<LowpolyDiagnostic>) -> Vec<i32> {
    let (mut kept, mut dropped_detail, mut dropped_tool) = (Vec::new(), 0usize, 0usize);
    for part in vertex_components(mesh, faces) {
        if part.iter().any(|&f| part_role_str(mesh, f) == "form") {
            kept.extend(part);
        } else {
            for f in part {
                match part_role_str(mesh, f) {
                    "detail" => dropped_detail += 1,
                    "tool" => dropped_tool += 1,
                    _ => {}
                }
            }
        }
    }
    if dropped_detail != 0 || dropped_tool != 0 {
        let dropped_json = format!("{{\"detail\":{dropped_detail},\"tool\":{dropped_tool}}}");
        diagnostics.push(LowpolyDiagnostic {
            severity: "info",
            message: format!("lowpoly drops the detail and tool parts (faces by role: {dropped_json})"),
            detail_json: format!("{{\"dropped\":{dropped_json}}}"),
        });
    }
    kept.sort_unstable();
    kept
}

// ============================================================================================
// Public Entrypoint: `lowpoly_full`
// ============================================================================================

/// Full-contract lowpoly pipeline matching `packages/modeling/src/lowpoly.ts:lowpolyFaces`.
pub fn lowpoly_full(
    mesh: &mut EditMesh,
    faces: &[i32],
    options: &LowpolyFullOptions,
) -> Result<LowpolyFullReport, BevelError> {
    let hard_angle = options.hard_angle;
    if !(hard_angle.is_finite() && hard_angle > 0.0 && hard_angle < 180.0) {
        return Err(invalid_arg("hardAngle is in (0, 180) degrees", format!("{{\"hardAngle\":{}}}", fmt_f64(hard_angle))));
    }
    if options.target_faces < 4 {
        return Err(invalid_arg("targetFaces is an integer >= 4", format!("{{\"targetFaces\":{}}}", options.target_faces)));
    }
    let target_faces = options.target_faces as usize;
    if let Some(slivers) = options.slivers {
        if !(slivers.is_finite() && slivers > 0.0) {
            return Err(invalid_arg("slivers is a finite width > 0", format!("{{\"slivers\":{}}}", fmt_f64(slivers))));
        }
    }
    let weight = options.silhouette_weight.unwrap_or(1.0);
    if (!options.silhouette_eyes.is_empty() || options.silhouette_weight.is_some()) && !(weight.is_finite() && weight >= 0.0) {
        return Err(invalid_arg("silhouette.weight is finite and >= 0", format!("{{\"weight\":{}}}", fmt_f64(weight))));
    }
    if let Some(ref tags) = options.tags {
        if tags.group_prefix.is_empty() {
            return Err(invalid_arg("tags.groupPrefix is a non-empty string", "{\"groupPrefix\":\"\"}".to_string()));
        }
    }
    if let Some(q) = options.quads {
        if !(q.max_angle.is_finite() && q.max_angle >= 0.0 && q.max_angle < 90.0) {
            return Err(invalid_arg("maxAngle is in [0, 90)", format!("{{\"maxAngle\":{}}}", fmt_f64(q.max_angle))));
        }
        if !(q.max_planarity.is_finite() && q.max_planarity >= 0.0) {
            return Err(invalid_arg("maxPlanarity is finite and >= 0", format!("{{\"maxPlanarity\":{}}}", fmt_f64(q.max_planarity))));
        }
    }
    if let Some(vs) = options.union.voxel_size {
        if !(vs.is_finite() && vs > 0.0) {
            return Err(invalid_arg("voxelSize is a finite length > 0", format!("{{\"voxelSize\":{}}}", fmt_f64(vs))));
        }
    }
    if let Some(me) = options.max_error {
        if !(me.is_finite() && me > 0.0) {
            return Err(invalid_arg("maxError is a finite length > 0", format!("{{\"maxError\":{}}}", fmt_f64(me))));
        }
    }

    let mut diagnostics = Vec::new();
    let live_input: Vec<i32> = faces.iter().copied().filter(|&f| mesh.is_face_alive(f)).collect();
    let kept = if options.roles_form_only { form_parts(mesh, &live_input, &mut diagnostics) } else { live_input.clone() };
    if kept.is_empty() {
        return Err(failed_precondition(
            "lowpoly({ roles: 'form' }) keeps at least one part with a form face",
            format!("{{\"faces\":{}}}", live_input.len()),
            Some("mark the body's faces 'form' (m.markRole), or omit roles"),
        ));
    }

    let input = extract_faces_full(mesh, &kept)?;
    let parts = vertex_components(&input, &input.faces());
    let mut part_volumes = Vec::with_capacity(parts.len());
    for (index, part) in parts.iter().enumerate() {
        let volume = faces_volume(&input, part);
        let is_closed = closed_faces(&input, part);
        if !is_closed || !(volume > 0.0) {
            let hint = if volume < 0.0 {
                "the part is inside-out: m.flip its faces or rebuild it, then rerun lowpoly"
            } else {
                "close the part first (m.fillHoles or voxel.fillHoles), then rerun lowpoly"
            };
            return Err(failed_precondition(
                "every part is a closed, outward-oriented shell (positive volume)",
                format!("{{\"part\":{index},\"faces\":{},\"volume\":{},\"closed\":{is_closed}}}", part.len(), fmt_f64(volume)),
                Some(hint),
            ));
        }
        part_volumes.push(volume);
    }

    let mut inner = Vec::new();
    let mut last_simplify_json = "{}".to_string();
    let prefix = options.tags.as_ref().map(|t| t.group_prefix.as_str());
    let mut preserved_groups: BTreeMap<String, Vec<i32>> = BTreeMap::new();
    if let (Some(pref), Some(tags)) = (prefix, options.tags.as_ref()) {
        if tags.preserve_groups {
            let matching: Vec<(usize, String)> = input
                .tag_names
                .iter()
                .enumerate()
                .filter(|(_, n)| n.starts_with(pref))
                .map(|(i, n)| (i, n.clone()))
                .collect();
            for f in input.faces() {
                let key = matching.iter().find(|(i, _)| input.has_tag(f, *i as i32)).map(|(_, n)| n.clone()).unwrap_or_default();
                preserved_groups.entry(key).or_default().push(f);
            }
        }
    }
    let preserve_tagged = !preserved_groups.is_empty() && !(preserved_groups.len() == 1 && preserved_groups.contains_key(""));

    let (mut shell, mut work, union_outcome, slivers_outcome);
    if !preserve_tagged {
        shell = clone_mesh_full(&input)?;
        union_outcome = union_parts(&mut shell, &parts, options)?;
        work = clone_mesh_full(&shell)?;
        slivers_outcome = simplify_shell(&mut work, target_faces, hard_angle, weight, options, &mut inner, &mut last_simplify_json)?;
    } else {
        shell = extract_faces_full(&input, &[])?;
        work = extract_faces_full(&input, &[])?;
        let entries: Vec<(String, Vec<i32>)> = preserved_groups.into_iter().collect();
        let total_group_faces = entries.iter().map(|(_, fs)| fs.len()).sum::<usize>().max(1);
        let mut remaining_budget = target_faces.max(entries.len() * 4);
        let mut combined_union = UnionOutcome::none();
        for (idx, (tag_name, group_face_ids)) in entries.iter().enumerate() {
            let mut sub = extract_faces_full(&input, group_face_ids)?;
            let sub_parts = vertex_components(&sub, &sub.faces());
            let joined = union_parts(&mut sub, &sub_parts, options)?;
            if joined.union != LowpolyUnionKind::None {
                combined_union = joined;
            }
            append_mesh_full(&mut shell, &sub)?;

            let left_groups = entries.len() - idx - 1;
            let proportional = ((((target_faces as f64) * (group_face_ids.len() as f64) / (total_group_faces as f64)) + 0.5).floor() as usize).max(4);
            let group_target = if idx == entries.len() - 1 {
                remaining_budget.max(4)
            } else {
                proportional.min(remaining_budget.saturating_sub(left_groups * 4).max(4))
            };
            remaining_budget = remaining_budget.saturating_sub(group_target).max(4 * left_groups);

            let _ = simplify_shell(&mut sub, group_target, hard_angle, weight, options, &mut inner, &mut last_simplify_json)?;
            if !tag_name.is_empty() {
                let tag_idx = sub.tag_index(tag_name, true);
                for f in sub.faces() {
                    sub.add_tag(f, tag_idx);
                }
            }
            append_mesh_full(&mut work, &sub)?;
        }
        union_outcome = combined_union;
        slivers_outcome = None;
    }

    let shell_ext = extents(&shell);
    let scale = hypot3(shell_ext[0], shell_ext[1], shell_ext[2]);
    if let Some(ref uv_opts) = options.uv {
        auto_uv_full(&mut work, uv_opts, options.work_budget)?;
    }

    let components = vertex_components(&work, &work.faces());
    let mut group_names: BTreeSet<String> = BTreeSet::new();
    let mut groups = Vec::with_capacity(components.len());
    for (k, comp) in components.iter().enumerate() {
        let (mut source_order, mut source_set) = (Vec::new(), BTreeSet::new());
        for &f in comp {
            for (t, name) in work.tag_names.iter().enumerate() {
                if work.has_tag(f, t as i32) && source_set.insert(name.clone()) {
                    source_order.push(name.clone());
                }
            }
        }
        let mut tag = None;
        if preserve_tagged {
            if let Some(pref) = prefix {
                tag = source_order.iter().find(|s| s.starts_with(pref)).cloned();
                if let Some(ref t) = tag {
                    group_names.insert(t.clone());
                }
            }
        } else if let Some(pref) = prefix {
            let t_name = format!("{pref}{k}");
            group_names.insert(t_name.clone());
            let tid = work.tag_index(&t_name, true);
            for &f in comp {
                work.add_tag(f, tid);
            }
            tag = Some(t_name);
        }
        groups.push(LowpolyGroupInfo {
            tag,
            faces: comp.len(),
            closed: closed_faces(&work, comp),
            volume: faces_volume(&work, comp),
            sources: source_set.into_iter().filter(|s| !group_names.contains(s)).collect(),
        });
    }

    let tris = triangle_count(&work);
    let quality = quad_metrics(&work, &work.faces());
    let shell_soup = extract_tri_soup(&shell, None);
    let work_soup = extract_tri_soup(&work, None);
    let deviation = surface_deviation(&shell_soup.pos, &shell_soup.tris, &work_soup.pos, &work_soup.tris);

    let max_planarity = options.quads.map_or(0.02, |q| q.max_planarity);
    let mut issues = Vec::new();
    let mut warn_issue = |code: LowpolyIssueCode, detail_json: String| {
        issues.push(LowpolyIssue { code, severity: "warn", detail_json });
    };
    for (k, g) in groups.iter().enumerate() {
        if !g.closed || !(g.volume > 0.0) {
            warn_issue(LowpolyIssueCode::NotClosed, format!("{{\"component\":{k},\"volume\":{}}}", fmt_f64(g.volume)));
        }
    }
    if deviation.distance.max > MAX_DEVIATION * scale {
        warn_issue(LowpolyIssueCode::Deviation, format!("{{\"hausdorff\":{},\"limit\":{}}}", fmt_f64(deviation.distance.max), fmt_f64(MAX_DEVIATION * scale)));
    }
    if options.quads.is_some() {
        if quality.quad_area_ratio < MIN_QUAD_RATIO {
            warn_issue(LowpolyIssueCode::QuadRatio, format!("{{\"quadAreaRatio\":{},\"limit\":{}}}", fmt_f64(quality.quad_area_ratio), fmt_f64(MIN_QUAD_RATIO)));
        }
        if quality.planarity_p99 > max_planarity {
            warn_issue(LowpolyIssueCode::Planarity, format!("{{\"planarityP99\":{},\"limit\":{}}}", fmt_f64(quality.planarity_p99), fmt_f64(max_planarity)));
        }
    }
    if quality.high_valence > 0 {
        warn_issue(LowpolyIssueCode::Valence, format!("{{\"highValence\":{}}}", quality.high_valence));
    }
    if tris > target_faces {
        warn_issue(LowpolyIssueCode::OverBudget, format!("{{\"tris\":{tris},\"targetFaces\":{target_faces}}}"));
    }

    for d in inner {
        if d.severity == "warn" {
            diagnostics.push(d);
        }
    }

    let mut report = LowpolyFullReport {
        face_count: work.face_count(),
        pass: issues.is_empty(),
        issues,
        union: union_outcome.union,
        fallback: union_outcome.union != LowpolyUnionKind::Exact && union_outcome.exact_error.is_some(),
        exact_error: union_outcome.exact_error,
        voxel_size: union_outcome.voxel_size,
        clusters: union_outcome.clusters,
        lost: union_outcome.lost,
        parts: parts.len(),
        part_volumes,
        components: groups,
        tris,
        quad_area_ratio: quality.quad_area_ratio,
        regular_valence: quality.regular_valence,
        high_valence: quality.high_valence,
        planarity_p99: quality.planarity_p99,
        deviation,
        scale,
        simplify_json: last_simplify_json,
        slivers: slivers_outcome,
        diagnostics,
    };
    let info_detail = report.detail_json();
    report.diagnostics.push(LowpolyDiagnostic {
        severity: "info",
        message: format!("lowpoly: {} part(s) -> {} component(s), {} tris", report.parts, report.components.len(), report.tris),
        detail_json: info_detail,
    });

    delete_faces_full(mesh, &live_input);
    append_mesh_full(mesh, &work)?;
    Ok(report)
}

// ============================================================================================
// Unit Tests
// ============================================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::cleanup::{mark_part_role, PartRole};
    use crate::ops::primitives::{append_box, append_sphere};
    use crate::ops::wave2::flip_faces;

    fn add_tagged_box(mesh: &mut EditMesh, size: Vec3, center: Vec3, tag: &str) -> Vec<i32> {
        let tag_id = if tag.is_empty() { -1 } else { mesh.tag_index(tag, true) };
        append_box(mesh, size, [1, 1, 1], center, Attribution { label: 0, material: 0, tag: tag_id }).unwrap()
    }

    fn build_hub_plates(width: f64, shift: f64) -> EditMesh {
        let mut m = EditMesh::new();
        add_tagged_box(&mut m, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "hub");
        for axis in 0..3 {
            for side in [-1.0f64, 1.0] {
                let mut size = [width, width, width];
                size[axis] = 0.1;
                let mut center = [shift, shift, shift];
                center[axis] = side * 0.55;
                let tag = format!("plate{}{}", axis, if side > 0.0 { "p" } else { "n" });
                add_tagged_box(&mut m, size, center, &tag);
            }
        }
        m
    }

    fn unmarked_hard_edges(mesh: &EditMesh, degrees: f64) -> usize {
        let limit = cos((degrees * std::f64::consts::PI) / 180.0);
        mesh.edges()
            .into_iter()
            .filter(|&e| {
                let (a, b) = (mesh.h_face[(e * 2) as usize], mesh.h_face[(e * 2 + 1) as usize]);
                a != NONE
                    && b != NONE
                    && dot(face_normal(mesh, a), face_normal(mesh, b)) < limit
                    && (mesh.e_flags[e as usize] & EDGE_SHARP) == 0
            })
            .count()
    }

    #[test]
    fn single_box_lowpoly_full_passes_and_emits_valid_json() {
        let mut mesh = EditMesh::new();
        add_tagged_box(&mut mesh, [2.0, 1.0, 1.0], [0.0, 0.0, 0.0], "body");
        let faces = mesh.faces();
        let opts = LowpolyFullOptions {
            target_faces: 100,
            tags: Some(LowpolyTagsOptions { group_prefix: "low".to_string(), preserve_groups: false }),
            ..Default::default()
        };
        let rep = lowpoly_full(&mut mesh, &faces, &opts).unwrap();
        assert_eq!(rep.union, LowpolyUnionKind::None);
        assert!(!rep.fallback);
        assert!(rep.pass);
        assert!(rep.issues.is_empty());
        assert_eq!(rep.parts, 1);
        assert_eq!(rep.components.len(), 1);
        assert!(rep.components[0].closed);
        assert_eq!(rep.components[0].tag.as_deref(), Some("low0"));
        assert_eq!(rep.components[0].sources, vec!["body".to_string()]);
        assert!((rep.components[0].volume - 2.0).abs() < 1e-9);
        assert!(rep.deviation.distance.max < 1e-9);
        let json = rep.to_json();
        assert!(json.contains("\"pass\":true"));
        assert!(json.contains("\"union\":\"none\""));
        assert!(json.contains("\"tag\":\"low0\""));
        assert!(json.contains("\"signed\":{\"inside\":"));
    }

    #[test]
    fn flush_hub_unions_exactly_via_retry_and_flush_plates_pass_all_gates() {
        let mut shifted = build_hub_plates(1.1, 0.05);
        let s_faces = shifted.faces();
        let rep = lowpoly_full(
            &mut shifted,
            &s_faces,
            &LowpolyFullOptions {
                target_faces: 300,
                union: LowpolyUnionOptions { mode: LowpolyUnionMode::Exact, voxel_size: None },
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(rep.union, LowpolyUnionKind::Exact);
        assert!(!rep.fallback);
        assert!(rep.lost.is_none());
        assert_eq!(rep.parts, 7);
        assert_eq!(rep.components.len(), 1);
        assert!(rep.components[0].closed);
        assert!((faces_volume(&shifted, &shifted.faces()) - 1.694).abs() < 1e-6);

        let mut flush = build_hub_plates(1.0, 0.0);
        let f_faces = flush.faces();
        let rep2 = lowpoly_full(&mut flush, &f_faces, &LowpolyFullOptions { target_faces: 300, ..Default::default() }).unwrap();
        assert_eq!(rep2.union, LowpolyUnionKind::Exact);
        assert!(!rep2.fallback);
        assert!(rep2.pass, "issues: {:?}", rep2.issues);
        assert!((faces_volume(&flush, &flush.faces()) - 1.6).abs() < 1e-6);
    }

    #[test]
    fn mixed_auto_fallback_voxels_only_touching_cluster_and_tracks_lost_materials() {
        let mut mesh = EditMesh::new();
        add_tagged_box(&mut mesh, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "a");
        add_tagged_box(&mut mesh, [1.0, 1.0, 1.0], [1.0, 1.0, 0.0], "edge");
        add_tagged_box(&mut mesh, [1.0, 1.0, 1.0], [6.0, 0.0, 0.0], "far");
        let steel = mesh.name_index_material("steel");
        let paint = mesh.name_index_material("paint");
        let far_tag = mesh.tag_index("far", false);
        let edge_tag = mesh.tag_index("edge", false);
        for f in mesh.faces() {
            if mesh.has_tag(f, far_tag) { mesh.f_material[f as usize] = steel; }
            if mesh.has_tag(f, edge_tag) { mesh.f_material[f as usize] = paint; }
        }

        let mut exact_mesh = clone_mesh_full(&mesh).unwrap();
        let exact_faces = exact_mesh.faces();
        let exact_err = lowpoly_full(
            &mut exact_mesh,
            &exact_faces,
            &LowpolyFullOptions {
                target_faces: 200,
                union: LowpolyUnionOptions { mode: LowpolyUnionMode::Exact, voxel_size: None },
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(exact_err.code, "model-partial");

        let faces = mesh.faces();
        let rep = lowpoly_full(
            &mut mesh,
            &faces,
            &LowpolyFullOptions {
                target_faces: 200,
                union: LowpolyUnionOptions { mode: LowpolyUnionMode::Auto, voxel_size: Some(0.1) },
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(rep.union, LowpolyUnionKind::Mixed);
        assert!(rep.fallback);
        assert_eq!(rep.exact_error.as_deref(), Some("model-partial"));
        assert_eq!(rep.clusters, Some(1));
        assert_eq!(rep.components.len(), 2);
        let lost = rep.lost.as_ref().expect("mixed union reports lost");
        assert!(!lost.materials.contains_key("steel"));
        let steel_idx = mesh.name_index_material("steel");
        assert!(mesh.faces().into_iter().any(|f| mesh.f_material[f as usize] == steel_idx));
    }

    #[test]
    fn voxel_mode_defaults_size_tiles_fans_keeps_hard_edges_and_reports_loss() {
        // Default voxelSize = thinnest / 2 = 0.05 on hubPlates, highValence <= 1, quad dominance.
        let mut auto = build_hub_plates(1.1, 0.05);
        let a_faces = auto.faces();
        let rep_auto = lowpoly_full(
            &mut auto,
            &a_faces,
            &LowpolyFullOptions {
                target_faces: 300,
                union: LowpolyUnionOptions { mode: LowpolyUnionMode::Voxel, voxel_size: None },
                ..Default::default()
            },
        )
        .unwrap();
        assert!((rep_auto.voxel_size.unwrap() - 0.05).abs() < 1e-12);
        assert!(rep_auto.high_valence <= 1);
        assert!(
            rep_auto.quad_area_ratio >= 0.75,
            "expected rep_auto.quad_area_ratio >= 0.75, got {}",
            rep_auto.quad_area_ratio
        );
        assert!(rep_auto.planarity_p99 <= 0.02);
        assert_eq!(unmarked_hard_edges(&auto, 45.0), 0);
        let plain_lost = rep_auto.lost.as_ref().unwrap();
        assert!(plain_lost.labels.is_empty() && plain_lost.materials.is_empty() && plain_lost.corners.is_empty() && plain_lost.by_source.is_empty());

        // AS-02-T2: loss accounting of labels, materials, corners by source.
        let mut mesh = build_hub_plates(1.1, 0.05);
        let rail = mesh.name_index_label("rail");
        let steel = mesh.name_index_material("steel");
        let hub = mesh.tag_index("hub", false);
        let plate = mesh.tag_index("plate0p", false);
        let (mut hub_faces, mut plate_corners) = (0usize, 0usize);
        for f in mesh.faces() {
            if mesh.has_tag(f, hub) {
                mesh.f_label[f as usize] = rail;
                hub_faces += 1;
            }
            if mesh.has_tag(f, plate) {
                mesh.f_material[f as usize] = steel;
                for h in mesh.face_halves(f) {
                    mesh.set_corner(CornerChannelKind::Uv0, h, &[0.5, 0.5]);
                    plate_corners += 1;
                }
            }
        }
        let faces = mesh.faces();
        let rep = lowpoly_full(
            &mut mesh,
            &faces,
            &LowpolyFullOptions {
                target_faces: 300,
                union: LowpolyUnionOptions { mode: LowpolyUnionMode::Voxel, voxel_size: Some(0.1) },
                ..Default::default()
            },
        )
        .unwrap();
        let lost = rep.lost.as_ref().unwrap();
        assert!(rep.high_valence <= 1, "expected high_valence <= 1, got {}", rep.high_valence);
        assert!(rep.quad_area_ratio > 0.95, "expected quad_area_ratio > 0.95, got {}", rep.quad_area_ratio);
        assert_eq!(lost.labels.get("rail"), Some(&hub_faces));
        assert!(lost.materials.is_empty());
        assert_eq!(lost.corners.get("uv0"), Some(&plate_corners));
        assert_eq!(lost.by_source.get("hub"), Some(&LowpolyLostBySource { labels: hub_faces, materials: 0, corners: 0 }));
        assert_eq!(lost.by_source.get("plate0p"), Some(&LowpolyLostBySource { labels: 0, materials: 0, corners: plate_corners }));
    }

    #[test]
    fn preserve_groups_component_tags_union_none_and_determinism() {
        // 3 boxes -> 2 components with groupPrefix 'g' and source mapping.
        let mut m3 = EditMesh::new();
        add_tagged_box(&mut m3, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "a");
        add_tagged_box(&mut m3, [1.0, 1.0, 1.0], [0.5, 0.5, 0.5], "b");
        add_tagged_box(&mut m3, [1.0, 1.0, 1.0], [4.0, 0.0, 0.0], "c");
        let f3 = m3.faces();
        let r3 = lowpoly_full(
            &mut m3,
            &f3,
            &LowpolyFullOptions {
                target_faces: 200,
                tags: Some(LowpolyTagsOptions { group_prefix: "g".to_string(), preserve_groups: false }),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(r3.parts, 3);
        let tags: Vec<Option<&str>> = r3.components.iter().map(|c| c.tag.as_deref()).collect();
        let sources: Vec<Vec<String>> = r3.components.iter().map(|c| c.sources.clone()).collect();
        assert_eq!(tags, vec![Some("g0"), Some("g1")]);
        assert_eq!(sources, vec![vec!["a".to_string(), "b".to_string()], vec!["c".to_string()]]);

        // preserveGroups + shared auto UV.
        let mut mesh = EditMesh::new();
        add_tagged_box(&mut mesh, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "bake:body");
        add_tagged_box(&mut mesh, [1.0, 1.0, 1.0], [0.5, 0.0, 0.0], "bake:body");
        add_tagged_box(&mut mesh, [1.0, 1.0, 1.0], [4.0, 0.0, 0.0], "bake:turret");
        let faces = mesh.faces();
        let rep = lowpoly_full(
            &mut mesh,
            &faces,
            &LowpolyFullOptions {
                target_faces: 100,
                tags: Some(LowpolyTagsOptions { group_prefix: "bake:".to_string(), preserve_groups: true }),
                uv: Some(LowpolyUvOptions { resolution: 256, padding: 2, ..Default::default() }),
                ..Default::default()
            },
        )
        .unwrap();
        let ptags: Vec<Option<&str>> = rep.components.iter().map(|c| c.tag.as_deref()).collect();
        assert_eq!(ptags, vec![Some("bake:body"), Some("bake:turret")]);
        for f in mesh.faces() {
            for h in mesh.face_halves(f) {
                assert!(mesh.corner(CornerChannelKind::Uv0, h).is_some());
            }
        }

        // union.mode == None skips unioning multi-part shells.
        let mut mn = EditMesh::new();
        add_tagged_box(&mut mn, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "x");
        add_tagged_box(&mut mn, [1.0, 1.0, 1.0], [0.5, 0.0, 0.0], "y");
        let fn_faces = mn.faces();
        let rn = lowpoly_full(
            &mut mn,
            &fn_faces,
            &LowpolyFullOptions {
                target_faces: 100,
                union: LowpolyUnionOptions { mode: LowpolyUnionMode::None, voxel_size: None },
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(rn.union, LowpolyUnionKind::None);
        assert_eq!(rn.components.len(), 2);

        // Byte-for-byte determinism across runs.
        let run = || {
            let mut m = build_hub_plates(1.1, 0.05);
            let fs = m.faces();
            lowpoly_full(
                &mut m,
                &fs,
                &LowpolyFullOptions {
                    target_faces: 300,
                    union: LowpolyUnionOptions { mode: LowpolyUnionMode::Voxel, voxel_size: Some(0.1) },
                    tags: Some(LowpolyTagsOptions { group_prefix: "low".to_string(), preserve_groups: false }),
                    ..Default::default()
                },
            )
            .unwrap();
            encode_fxem(&m, &FxemNames::from_mesh(&m))
        };
        assert_eq!(run(), run());
    }

    #[test]
    fn roles_form_only_preconditions_sphere_deviation_slivers_and_invalid_args() {
        // roles: 'form' drops detail parts.
        let mut mesh = EditMesh::new();
        add_tagged_box(&mut mesh, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "body");
        let detail = add_tagged_box(&mut mesh, [0.2, 0.2, 0.2], [3.0, 0.0, 0.0], "bolt");
        mark_part_role(&mut mesh, &detail, PartRole::Detail);
        let faces = mesh.faces();
        let rep = lowpoly_full(&mut mesh, &faces, &LowpolyFullOptions { target_faces: 100, roles_form_only: true, ..Default::default() }).unwrap();
        assert_eq!(rep.parts, 1);
        assert!(rep.diagnostics.iter().any(|d| d.message.contains("drops the detail and tool parts")));

        // Open and inside-out precondition failures.
        let mut open = EditMesh::new();
        let f_box = add_tagged_box(&mut open, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "");
        open.remove_face(f_box[0]);
        let of = open.faces();
        let err = lowpoly_full(&mut open, &of, &LowpolyFullOptions::default()).unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.detail_json.contains("\"closed\":false"));

        let mut flipped = EditMesh::new();
        let f_flip = add_tagged_box(&mut flipped, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "");
        flip_faces(&mut flipped, &f_flip).unwrap();
        let ff = flipped.faces();
        let err2 = lowpoly_full(
            &mut flipped,
            &ff,
            &LowpolyFullOptions { union: LowpolyUnionOptions { mode: LowpolyUnionMode::Voxel, voxel_size: Some(0.1) }, ..Default::default() },
        )
        .unwrap_err();
        assert_eq!(err2.code, "model-precondition");
        assert!(err2.hint.as_deref().unwrap().contains("inside-out"));

        // Sphere signed surface deviation.
        let mut sphere = EditMesh::new();
        append_sphere(&mut sphere, 0.5, 32, 16, [0.0, 0.0, 0.0], Attribution::default()).unwrap();
        let sf = sphere.faces();
        let srep = lowpoly_full(&mut sphere, &sf, &LowpolyFullOptions { target_faces: 60, ..Default::default() }).unwrap();
        assert!(srep.deviation.signed.inside.max > 0.01);
        assert!(srep.deviation.signed.outside.max > 0.01);
        assert!(srep.simplify_json.contains("\"quadric\":\"volume\""));

        // Stepped boxes sliver pass (C-410).
        let mut stepped = EditMesh::new();
        add_tagged_box(&mut stepped, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "a");
        add_tagged_box(&mut stepped, [1.0, 3.0, 1.0], [0.3, 0.0, 0.0015], "b");
        let stf = stepped.faces();
        let strep = lowpoly_full(
            &mut stepped,
            &stf,
            &LowpolyFullOptions { target_faces: 100_000, quads: None, slivers: Some(0.002), ..Default::default() },
        )
        .unwrap();
        let sl = strep.slivers.expect("slivers report present");
        assert_eq!((sl.found, sl.removed, sl.kept), (1, 1, 0));
        assert!(sl.max_move <= 0.002);
        assert!(sl.volume_change.abs() > 0.0 && sl.volume_change.abs() < 1e-3);

        // Invalid argument checks.
        let mut m = EditMesh::new();
        add_tagged_box(&mut m, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "");
        let mf = m.faces();
        for bad in [
            LowpolyFullOptions { target_faces: 2, ..Default::default() },
            LowpolyFullOptions { hard_angle: 0.0, ..Default::default() },
            LowpolyFullOptions { tags: Some(LowpolyTagsOptions { group_prefix: String::new(), preserve_groups: false }), ..Default::default() },
            LowpolyFullOptions { slivers: Some(-1.0), ..Default::default() },
        ] {
            assert_eq!(lowpoly_full(&mut m, &mf, &bad).unwrap_err().code, "model-invalid-argument");
        }
    }
}
