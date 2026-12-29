//! Full-contract CSG boolean operator (`union`, `difference`, `intersection`, `split`)
//! and face extraction (`extract_faces_mesh`), matching 100% of
//! `packages/modeling/src/boolean.ts` semantics directly on live `EditMesh` instances
//! with zero FXEM serialization roundtrips.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

use crate::dmath::{atan2, hypot3};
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
use crate::ops::assembly::append_mesh;
use crate::ops::boolean_job::{
    cavity_fault, run_boolean_job, BooleanJobOp, CavityFaultKind, BOOLEAN_MAX_LOCATIONS,
};
use crate::ops::cleanup::{collapse_slivers_with_origin, PartRole};
use crate::ops::fxem_jobs::FxemJobError;
use crate::ops::intersect::{edge_components, face_contacts, point_triangle_distance, Contact};
use crate::ops::primitives::Attribution;
use crate::ops::remesh_query::orient2d;
use crate::query::export_mesh::compact_edit_mesh;
use crate::query::quality_report::{json_escape, parse_json, JsonValue};
use crate::uv::fxem::FxemNames;

// ---- Constants (exact match with boolean.ts / planar.ts / geom.ts / job.ts) ---------------

pub const DEFAULT_WORK_BUDGET: f64 = 200_000_000.0;

const CROSS_SCAN: usize = 256;
const SLIVER_SHARE: f64 = 0.1;
const SLIVER_SIZE: f64 = 1e-3;
const CREASE_COS: f64 = 0.9999;
const STRAY_REACH: f64 = 1e-2;
const VALUE_TOLERANCE: f64 = 1e-5;
const IN_PLANE: f64 = 1e-12;

const WORK_BUDGET_HINT: &str =
    "reduce the operand detail, raise budget.work, or use the native backend (forgeax toolchain install modeling) when it is available";

// ---- Public Types -------------------------------------------------------------------------

pub type BooleanFullError = FxemJobError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BooleanDetailsMode {
    Weld,
    Float,
    Omit,
}

impl BooleanDetailsMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Weld => "weld",
            Self::Float => "float",
            Self::Omit => "omit",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BooleanOnPartial {
    Error,
    Accept,
}

#[derive(Debug, Clone)]
pub struct BooleanFullOptions {
    pub tolerance: f64,
    pub work_budget: f64,
    pub translate: Option<Vec3>,
    pub material: Option<String>,
    /// Pre-interned label index on `target` (`0` if unlabeled or resolved from `label`).
    pub label_id: i32,
    /// Optional label name to intern on `target` when `label_id == 0`.
    pub label: Option<String>,
    /// Pre-interned tag index on `target` (`-1` if untagged or resolved from `tag`).
    pub tag_id: i32,
    /// Optional tag name to intern on `target` when `tag_id < 0`.
    pub tag: Option<String>,
    pub on_partial: BooleanOnPartial,
    pub slivers: Option<f64>,
    pub details: BooleanDetailsMode,
    /// Raw unknown details string (preserves exact `model-invalid-argument` error detail).
    pub invalid_details: Option<String>,
    /// Optional face subset inside `target` (for `FaceSelector` operands).
    pub operand_faces: Option<Vec<u32>>,
}

impl Default for BooleanFullOptions {
    fn default() -> Self {
        Self {
            tolerance: 1e-5,
            work_budget: DEFAULT_WORK_BUDGET,
            translate: None,
            material: None,
            label_id: 0,
            label: None,
            tag_id: -1,
            tag: None,
            on_partial: BooleanOnPartial::Error,
            slivers: None,
            details: BooleanDetailsMode::Weld,
            invalid_details: None,
            operand_faces: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct BooleanDiagnostic {
    pub severity: &'static str,
    pub message: String,
    pub detail_json: String,
}

#[derive(Debug, Clone)]
pub struct BooleanFullLocation {
    pub reason: &'static str,
    pub position: Vec3,
    pub detail_json: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BooleanFullReport {
    pub operation: &'static str,
    pub status: &'static str,
    pub roles: BTreeMap<String, usize>,
    pub work_spent: f64,
    pub metrics: BTreeMap<String, f64>,
    pub locations: Vec<BooleanFullLocation>,
    pub diagnostics: Vec<BooleanDiagnostic>,
    pub unset_channels: Vec<String>,
    pub created_faces: usize,
    pub removed_faces: usize,
    pub boundary_edges: usize,
    pub seam_edges: usize,
}

impl BooleanFullReport {
    /// Serialize the full report plus the resulting mesh's name tables as UTF-8 JSON.
    pub fn to_json(&self, mesh: &EditMesh) -> String {
        let roles_json = format_usize_map(&self.roles);
        let metrics_json = format_f64_map(&self.metrics);
        let locs_json = format_locations(&self.locations);
        let diags_json = format_diagnostics(&self.diagnostics);
        let unset_json = format_string_array(&self.unset_channels);
        let names = FxemNames::from_mesh(mesh);
        let names_json = format!(
            "{{\"tags\":{},\"labels\":{},\"roles\":{},\"materials\":{},\"tagWords\":{}}}",
            format_string_array(&names.tags),
            format_string_array(&names.labels),
            format_string_array(&names.roles),
            format_string_array(&names.materials),
            names.tag_words,
        );
        format!(
            concat!(
                "{{\"operation\":{},\"status\":{},\"roles\":{},\"workSpent\":{},",
                "\"metrics\":{},\"locations\":{},\"diagnostics\":{},\"unsetChannels\":{},",
                "\"createdFaces\":{},\"removedFaces\":{},\"boundaryEdges\":{},\"seamEdges\":{},",
                "\"names\":{}}}"
            ),
            json_escape(self.operation),
            json_escape(self.status),
            roles_json,
            json_f64(self.work_spent),
            metrics_json,
            locs_json,
            diags_json,
            unset_json,
            self.created_faces,
            self.removed_faces,
            self.boundary_edges,
            self.seam_edges,
            names_json,
        )
    }
}

// ---- JSON Formatting Helpers --------------------------------------------------------------

fn json_f64(v: f64) -> String {
    if v.is_finite() {
        if v == 0.0 {
            "0".to_string()
        } else {
            format!("{v}")
        }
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

fn json_vec3(v: Vec3) -> String {
    format!("[{},{},{}]", json_f64(v[0]), json_f64(v[1]), json_f64(v[2]))
}

fn format_string_array(items: &[String]) -> String {
    let parts: Vec<String> = items.iter().map(|s| json_escape(s)).collect();
    format!("[{}]", parts.join(","))
}

fn format_usize_map(map: &BTreeMap<String, usize>) -> String {
    let parts: Vec<String> = map
        .iter()
        .map(|(k, v)| format!("{}:{}", json_escape(k), v))
        .collect();
    format!("{{{}}}", parts.join(","))
}

fn format_f64_map(map: &BTreeMap<String, f64>) -> String {
    let parts: Vec<String> = map
        .iter()
        .map(|(k, v)| format!("{}:{}", json_escape(k), json_f64(*v)))
        .collect();
    format!("{{{}}}", parts.join(","))
}

fn format_location(loc: &BooleanFullLocation) -> String {
    match &loc.detail_json {
        Some(detail) => format!(
            "{{\"reason\":{},\"position\":{},\"detail\":{}}}",
            json_escape(loc.reason),
            json_vec3(loc.position),
            detail,
        ),
        None => format!(
            "{{\"reason\":{},\"position\":{}}}",
            json_escape(loc.reason),
            json_vec3(loc.position),
        ),
    }
}

fn format_locations(locs: &[BooleanFullLocation]) -> String {
    let parts: Vec<String> = locs.iter().map(format_location).collect();
    format!("[{}]", parts.join(","))
}

fn format_diagnostics(diags: &[BooleanDiagnostic]) -> String {
    let parts: Vec<String> = diags
        .iter()
        .map(|d| {
            format!(
                "{{\"severity\":{},\"message\":{},\"detail\":{}}}",
                json_escape(d.severity),
                json_escape(&d.message),
                d.detail_json,
            )
        })
        .collect();
    format!("[{}]", parts.join(","))
}

fn op_name(op: BooleanJobOp) -> &'static str {
    match op {
        BooleanJobOp::Union => "union",
        BooleanJobOp::Difference => "difference",
        BooleanJobOp::Intersection => "intersection",
        BooleanJobOp::Split => "split",
    }
}

fn cavity_hint(kind: CavityFaultKind) -> &'static str {
    match kind {
        CavityFaultKind::Flat => {
            "a component without volume cannot be a tool: remove it or give it thickness"
        }
        CavityFaultKind::Nested => {
            "a cavity inside another cavity is a cavity the tool cannot carry: build the inner solid separately and union it after the cut"
        }
        CavityFaultKind::Orphan => {
            "a cavity that no solid of the tool contains is not a solid: remove it, or enlarge the solid so it surrounds the cavity"
        }
        CavityFaultKind::Touching => {
            "a cavity that touches the wall of its solid cannot be told apart from the outside: leave a wall of at least the tolerance around it"
        }
        CavityFaultKind::Crossing => {
            "a cavity that pokes through the wall of its solid, or into another cavity, is not a void inside a solid: keep each cavity wholly inside one solid and apart from the others"
        }
    }
}

fn cavity_kind_str(kind: CavityFaultKind) -> &'static str {
    match kind {
        CavityFaultKind::Flat => "flat",
        CavityFaultKind::Touching => "touching",
        CavityFaultKind::Orphan => "orphan",
        CavityFaultKind::Crossing => "crossing",
        CavityFaultKind::Nested => "nested",
    }
}

fn map_boolean_error(err: KernelError, budget: f64) -> BooleanFullError {
    if err.code == KernelErrorCode::Precondition && err.field == "work-budget" {
        let units = err
            .reason
            .strip_prefix("work:")
            .and_then(|s| s.split(':').next())
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(budget + 1.0);
        return FxemJobError {
            code: "model-work-budget",
            message: format!("the job stays within {} work units", json_f64(budget)),
            detail_json: format!(
                "{{\"units\":{},\"budget\":{}}}",
                json_f64(units),
                json_f64(budget)
            ),
            hint: Some(WORK_BUDGET_HINT.to_string()),
        };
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

// ---- Geometry Helpers (exact parity with geom.ts & boolean.ts) ----------------------------

fn part_role_of(mesh: &EditMesh, f: i32) -> PartRole {
    let raw = (mesh.f_flags[f as usize] & FACE_ROLE_MASK) >> FACE_ROLE_SHIFT;
    PartRole::from_u8(raw).unwrap_or(PartRole::Form)
}

fn all_detail(mesh: &EditMesh) -> bool {
    let faces = mesh.faces();
    !faces.is_empty()
        && faces
            .iter()
            .all(|&f| part_role_of(mesh, f) == PartRole::Detail)
}

fn floating_faces(mesh: &EditMesh) -> Vec<i32> {
    mesh.faces()
        .into_iter()
        .filter(|&f| (mesh.f_flags[f as usize] & FACE_FLOAT) != 0)
        .collect()
}

fn without_faces(mesh: &EditMesh, drop_list: &[i32]) -> Vec<i32> {
    let drop_set: BTreeSet<i32> = drop_list.iter().copied().collect();
    mesh.faces()
        .into_iter()
        .filter(|f| !drop_set.contains(f))
        .collect()
}

fn faces_volume(mesh: &EditMesh, faces: &[i32]) -> f64 {
    let Some(&first) = faces.first() else {
        return 0.0;
    };
    let start = mesh.f_half[first as usize];
    if start == NONE {
        return 0.0;
    }
    let pivot = mesh.position(mesh.h_vert[start as usize]);
    faces_volume_about(mesh, faces.iter().copied(), pivot)
}

fn faces_area(mesh: &EditMesh, faces: &[i32]) -> f64 {
    let mut total = 0.0;
    for &f in faces {
        total += face_area(mesh, f);
    }
    total
}

/// Exact Van Oosterom-Strackee generalized winding number matching `geom.ts:windingNumber`.
fn winding_number_mesh(mesh: &EditMesh, faces: &[i32], p: Vec3) -> f64 {
    let [px, py, pz] = p;
    let mut total = 0.0;
    for &face in faces {
        let first = mesh.f_half[face as usize];
        if first == NONE {
            continue;
        }
        let pa = mesh.position(mesh.h_vert[first as usize]);
        let ax = pa[0] - px;
        let ay = pa[1] - py;
        let az = pa[2] - pz;
        let la = hypot3(ax, ay, az);

        let second = mesh.h_next[first as usize];
        let pb = mesh.position(mesh.h_vert[second as usize]);
        let mut bx = pb[0] - px;
        let mut by = pb[1] - py;
        let mut bz = pb[2] - pz;
        let mut lb = hypot3(bx, by, bz);

        let mut half = mesh.h_next[second as usize];
        while half != first {
            let pc = mesh.position(mesh.h_vert[half as usize]);
            let cx = pc[0] - px;
            let cy = pc[1] - py;
            let cz = pc[2] - pz;
            let lc = hypot3(cx, cy, cz);
            let num =
                ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
            if !(num.abs() <= IN_PLANE * la * lb * lc) {
                let den = la * lb * lc
                    + (ax * bx + ay * by + az * bz) * lc
                    + (ax * cx + ay * cy + az * cz) * lb
                    + (bx * cx + by * cy + bz * cz) * la;
                total += 2.0 * atan2(num, den);
            }
            bx = cx;
            by = cy;
            bz = cz;
            lb = lc;
            half = mesh.h_next[half as usize];
        }
    }
    total / (4.0 * std::f64::consts::PI)
}

fn barycentric(p: Vec3, a: Vec3, b: Vec3, c: Vec3) -> Vec3 {
    let v0 = sub(b, a);
    let v1 = sub(c, a);
    let v2 = sub(p, a);
    let d00 = dot(v0, v0);
    let d01 = dot(v0, v1);
    let d11 = dot(v1, v1);
    let d20 = dot(v2, v0);
    let d21 = dot(v2, v1);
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
    let points: Vec<Vec3> = mesh
        .face_vertices(f)
        .into_iter()
        .map(|v| mesh.position(v))
        .collect();
    if points.len() < 3 {
        return false;
    }
    let n = newell(&points);
    let drop = if n[0].abs() >= n[1].abs() && n[0].abs() >= n[2].abs() {
        0
    } else if n[1].abs() >= n[2].abs() {
        1
    } else {
        2
    };
    let u = (drop + 1) % 3;
    let w = (drop + 2) % 3;
    let mut inside = false;
    let mut j = points.len() - 1;
    for i in 0..points.len() {
        let a = points[j];
        let b = points[i];
        if on_segment(p, a, b, eps) {
            return true;
        }
        let ya = a[w];
        let yb = b[w];
        let py = p[w];
        if (ya > py) != (yb > py) {
            let turn = orient2d(a[u], ya, b[u], yb, p[u], py);
            if (turn > 0.0) == (yb > ya) {
                inside = !inside;
            }
        }
        j = i;
    }
    inside
}

fn bounds_of(mesh: &EditMesh, min: &mut Vec3, max: &mut Vec3) {
    for v in mesh.vertices() {
        let p = mesh.position(v);
        for k in 0..3 {
            if p[k] < min[k] {
                min[k] = p[k];
            }
            if p[k] > max[k] {
                max[k] = p[k];
            }
        }
    }
}

fn diagonal_of(meshes: &[&EditMesh]) -> f64 {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for m in meshes {
        bounds_of(m, &mut min, &mut max);
    }
    length(sub(max, min))
}

fn mesh_center(mesh: &EditMesh) -> Vec3 {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    bounds_of(mesh, &mut min, &mut max);
    [
        (min[0] + max[0]) * 0.5,
        (min[1] + max[1]) * 0.5,
        (min[2] + max[2]) * 0.5,
    ]
}

fn loop_width(points: &[Vec3]) -> f64 {
    if points.is_empty() {
        return 0.0;
    }
    let mut longest = -1.0f64;
    let mut from = 0usize;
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
        let w = length(sub(r, [d[0] * t, d[1] * t, d[2] * t]));
        if w > width {
            width = w;
        }
    }
    width
}

fn interior_point(mesh: &EditMesh, f: i32) -> Vec3 {
    let points: Vec<Vec3> = mesh
        .face_vertices(f)
        .into_iter()
        .map(|v| mesh.position(v))
        .collect();
    let Some(indices) = triangulate_loop(&points) else {
        return face_centroid(mesh, f);
    };
    let mut best = face_centroid(mesh, f);
    let mut area = -1.0f64;
    for tri in indices.chunks_exact(3) {
        let a = points[tri[0]];
        let b = points[tri[1]];
        let c = points[tri[2]];
        let n = newell(&[a, b, c]);
        let size = dot(n, n);
        if size > area {
            area = size;
            best = [
                (a[0] + b[0] + c[0]) / 3.0,
                (a[1] + b[1] + c[1]) / 3.0,
                (a[2] + b[2] + c[2]) / 3.0,
            ];
        }
    }
    best
}

fn on_source_face(
    result: &EditMesh,
    face: i32,
    source: &EditMesh,
    source_face: i32,
    source_triangles: Option<&[[i32; 3]]>,
    tolerance: f64,
) -> bool {
    let outline: Vec<Vec3> = source
        .face_vertices(source_face)
        .into_iter()
        .map(|v| source.position(v))
        .collect();
    if outline.is_empty() {
        return false;
    }
    let normal = normalize(newell(&outline));
    let origin = outline[0];
    let in_plane = |p: Vec3| dot(sub(p, origin), normal).abs() <= tolerance;
    let vertices: Vec<Vec3> = result
        .face_vertices(face)
        .into_iter()
        .map(|v| result.position(v))
        .collect();
    if outline.iter().all(|&p| in_plane(p)) {
        return vertices.iter().all(|&p| in_plane(p))
            && inside_face(source, source_face, interior_point(result, face), tolerance);
    }
    let Some(tris) = source_triangles else {
        return false;
    };
    let surface: Vec<[Vec3; 3]> = tris
        .iter()
        .map(|t| {
            [
                source.position(source.h_vert[t[0] as usize]),
                source.position(source.h_vert[t[1] as usize]),
                source.position(source.h_vert[t[2] as usize]),
            ]
        })
        .collect();
    let on_surface = |p: Vec3| {
        surface
            .iter()
            .any(|tri| point_triangle_distance(p, tri) <= tolerance)
    };
    vertices.iter().all(|&p| on_surface(p)) && on_surface(interior_point(result, face))
}

fn stray_vertex(
    result: &EditMesh,
    sources: &[&EditMesh; 2],
    op: BooleanJobOp,
    reach: f64,
) -> Option<Vec3> {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    bounds_of(sources[0], &mut min, &mut max);
    if op == BooleanJobOp::Union {
        bounds_of(sources[1], &mut min, &mut max);
    }
    let slack = reach * length(sub(max, min));
    for v in result.vertices() {
        let p = result.position(v);
        for k in 0..3 {
            if p[k] < min[k] - slack || p[k] > max[k] + slack {
                return Some(p);
            }
        }
    }
    None
}

// ---- 1. extract_faces_mesh (exact parity with boolean.ts:extractFaces) --------------------

fn extract_faces_i32(source: &EditMesh, faces: &[i32]) -> EditMesh {
    let mut out = EditMesh::new();
    out.tag_names = source.tag_names.clone();
    out.patch_count = source.patch_count;
    out.label_names = source.label_names.clone();
    out.role_names = source.role_names.clone();
    out.material_names = source.material_names.clone();
    out.reserve_tag_words(source.tag_words);

    let present_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
        .into_iter()
        .filter(|&k| source.channels[k as usize].is_some())
        .collect();

    let mut vertex_of: BTreeMap<i32, i32> = BTreeMap::new();
    let mut mapped_loop: Vec<i32> = Vec::with_capacity(8);

    for &f in faces {
        if !source.is_face_alive(f) {
            continue;
        }
        mapped_loop.clear();
        let from_halves = source.face_halves(f);
        for &h in &from_halves {
            let v = source.h_vert[h as usize];
            let mapped = *vertex_of.entry(v).or_insert_with(|| {
                let p = source.position(v);
                out.add_vertex(p[0], p[1], p[2])
                    .expect("extracted vertex count cannot exceed source capacity")
            });
            mapped_loop.push(mapped);
        }
        let Ok(g) = out.add_face(&mapped_loop, 0) else {
            continue;
        };
        source.copy_face_attributes_to(f, &mut out, g);
        let to_halves = out.face_halves(g);
        for (i, &fh) in from_halves.iter().enumerate() {
            let th = to_halves[i];
            for &kind in &present_channels {
                if let Some(val) = source.corner(kind, fh) {
                    out.set_corner(kind, th, val);
                }
            }
            let flags = source.e_flags[(fh >> 1) as usize];
            if flags != 0 {
                out.e_flags[(th >> 1) as usize] = flags;
            }
        }
    }
    out
}

/// Copy `faces` with their attributes, corner channels, edge flags, and name tables into a new `EditMesh`.
/// Matches `packages/modeling/src/boolean.ts::extractFaces`.
pub fn extract_faces_mesh(source: &EditMesh, faces: &[u32]) -> EditMesh {
    let ids: Vec<i32> = faces
        .iter()
        .filter_map(|&f| i32::try_from(f).ok())
        .collect();
    extract_faces_i32(source, &ids)
}

// ---- 2. Preconditions & Cavity Cover Checks -----------------------------------------------

fn closed_check(mesh: &EditMesh, which: &str) -> Result<(), BooleanFullError> {
    if mesh.face_count() == 0 {
        return Err(FxemJobError {
            code: "model-precondition",
            message: format!("the {which} has faces"),
            detail_json: format!("{{\"operand\":{}}}", json_escape(which)),
            hint: None,
        });
    }
    for e in mesh.edges() {
        if !mesh.is_boundary_edge(e) {
            continue;
        }
        let [a, b] = mesh.edge_vertices(e);
        return Err(FxemJobError {
            code: "model-precondition",
            message: format!("the {which} is a closed manifold (every edge has two faces)"),
            detail_json: format!(
                "{{\"operand\":{},\"openEdge\":[{},{}]}}",
                json_escape(which),
                json_vec3(mesh.position(a)),
                json_vec3(mesh.position(b)),
            ),
            hint: Some(
                "close the openings first with m.fillHoles(sel.edges.meshBoundary()), then rerun the boolean"
                    .to_string(),
            ),
        });
    }
    let live = mesh.faces();
    let vol = faces_volume(mesh, &live);
    if vol <= 0.0 {
        return Err(FxemJobError {
            code: "model-precondition",
            message: format!("the {which} encloses a positive volume (outward-facing)"),
            detail_json: format!(
                "{{\"operand\":{},\"volume\":{}}}",
                json_escape(which),
                json_f64(vol),
            ),
            hint: Some("flip inside-out components with m.orient(sel.all())".to_string()),
        });
    }
    Ok(())
}

fn without_covered_cavities(
    target: &EditMesh,
    operand: &EditMesh,
    tolerance: f64,
) -> Option<EditMesh> {
    let parts = edge_components(operand);
    let mut cavities: Vec<&[i32]> = Vec::new();
    let mut solids: Vec<&[i32]> = Vec::new();
    for faces in &parts.faces {
        if faces_volume(operand, faces) < 0.0 {
            cavities.push(faces);
        } else {
            solids.push(faces);
        }
    }
    if cavities.is_empty() {
        return None;
    }
    let target_parts = edge_components(target);
    if target_parts
        .faces
        .iter()
        .any(|faces| faces_volume(target, faces) < 0.0)
    {
        return None;
    }
    let target_faces = target.faces();
    for faces in cavities {
        let shell = extract_faces_i32(operand, faces);
        for f in shell.faces() {
            if !(winding_number_mesh(target, &target_faces, face_centroid(&shell, f)) > 0.5 - 1e-6)
            {
                return None;
            }
        }
        let mut probe = target.clone();
        let base = edge_components(&probe).faces.len();
        if append_mesh(
            &mut probe,
            &shell,
            [0.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .is_err()
        {
            return None;
        }
        let joined = edge_components(&probe);
        let (contacts, _) = face_contacts(&probe, CROSS_SCAN, tolerance, None);
        for c in contacts {
            if c.contact != Contact::Cross {
                continue;
            }
            let [fa, fb] = c.faces;
            let ca = joined.of.get(&fa).copied().unwrap_or(0);
            let cb = joined.of.get(&fb).copied().unwrap_or(0);
            if (ca >= base) != (cb >= base) {
                return None;
            }
        }
    }
    let mut flat_solids: Vec<i32> = Vec::new();
    for s in solids {
        flat_solids.extend_from_slice(s);
    }
    Some(extract_faces_i32(operand, &flat_solids))
}

fn component_check(
    mesh: &EditMesh,
    which: &str,
    tolerance: f64,
    budget: f64,
) -> Result<(), BooleanFullError> {
    let parts = edge_components(mesh);
    if parts.faces.len() < 2 {
        return Ok(());
    }
    if which == "operand" {
        let fault =
            cavity_fault(mesh, tolerance, budget).map_err(|e| map_boolean_error(e, budget))?;
        let Some(f) = fault else {
            return Ok(());
        };
        let faces = &parts.faces[f.component];
        let vol = faces_volume(mesh, faces);
        return Err(FxemJobError {
            code: "model-precondition",
            message: "every component of the operand is a solid or a cavity strictly inside exactly one solid (no nested, flat, orphan, touching or crossing shells)".to_string(),
            detail_json: format!(
                "{{\"operand\":{},\"fault\":{},\"component\":{},\"faces\":{},\"volume\":{}}}",
                json_escape(which),
                json_escape(cavity_kind_str(f.kind)),
                f.component,
                faces.len(),
                json_f64(vol),
            ),
            hint: Some(cavity_hint(f.kind).to_string()),
        });
    }
    let (contacts, _) = face_contacts(mesh, CROSS_SCAN, tolerance, None);
    for c in contacts {
        if c.contact != Contact::Cross {
            continue;
        }
        let [fa, fb] = c.faces;
        let ca = parts.of.get(&fa).copied();
        let cb = parts.of.get(&fb).copied();
        if ca == cb {
            continue;
        }
        return Err(FxemJobError {
            code: "model-precondition",
            message: "the target components do not overlap each other (one boolean needs one solid)"
                .to_string(),
            detail_json: format!(
                "{{\"operand\":{},\"components\":[{},{}],\"faces\":[{},{}]}}",
                json_escape(which),
                ca.unwrap_or(0),
                cb.unwrap_or(0),
                fa,
                fb,
            ),
            hint: Some(
                "union the overlapping target bodies first with m.union(...), then rerun the boolean"
                    .to_string(),
            ),
        });
    }
    Ok(())
}

// ---- 3. Provenance Writing, Edge Flagging & Cut Curve -------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SourceKey {
    operand: u8,
    face: i32,
}

#[derive(Clone, Copy)]
struct FlaggedEdge {
    a: Vec3,
    b: Vec3,
    flags: u8,
    lo: Vec3,
    hi: Vec3,
}

fn job_triangles(mesh: &EditMesh) -> Vec<Option<Vec<[i32; 3]>>> {
    let fcount = mesh.face_high_water.max(0) as usize;
    let mut out = vec![None; fcount];
    for f in mesh.faces() {
        let halves = mesh.face_halves(f);
        let pts: Vec<Vec3> = halves
            .iter()
            .map(|&h| mesh.position(mesh.h_vert[h as usize]))
            .collect();
        let Some(indices) = triangulate_loop(&pts) else {
            continue;
        };
        let mut tris = Vec::with_capacity(indices.len() / 3);
        for chunk in indices.chunks_exact(3) {
            tris.push([halves[chunk[0]], halves[chunk[1]], halves[chunk[2]]]);
        }
        out[f as usize] = Some(tris);
    }
    out
}

fn flagged_near(
    cache: &mut BTreeMap<(u8, i32), Vec<FlaggedEdge>>,
    operand: u8,
    src: &EditMesh,
    sf: i32,
    target: &EditMesh,
    halves: &[i32],
    tolerance: f64,
) -> Vec<FlaggedEdge> {
    let all = cache.entry((operand, sf)).or_insert_with(|| {
        let mut list = Vec::new();
        for h in src.face_halves(sf) {
            let flags = src.e_flags[(h >> 1) as usize];
            if flags == 0 {
                continue;
            }
            let a = src.position(src.h_vert[h as usize]);
            let b = src.position(src.h_vert[src.h_next[h as usize] as usize]);
            let pad = 2.0
                * (tolerance
                    + 1e-9 * ((b[0] - a[0]).abs() + (b[1] - a[1]).abs() + (b[2] - a[2]).abs()));
            list.push(FlaggedEdge {
                a,
                b,
                flags,
                lo: [
                    a[0].min(b[0]) - pad,
                    a[1].min(b[1]) - pad,
                    a[2].min(b[2]) - pad,
                ],
                hi: [
                    a[0].max(b[0]) + pad,
                    a[1].max(b[1]) + pad,
                    a[2].max(b[2]) + pad,
                ],
            });
        }
        list
    });
    if all.is_empty() {
        return Vec::new();
    }
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &h in halves {
        let p = target.position(target.h_vert[h as usize]);
        for k in 0..3 {
            lo[k] = lo[k].min(p[k]);
            hi[k] = hi[k].max(p[k]);
        }
    }
    all.iter()
        .copied()
        .filter(|e| {
            e.lo[0] <= hi[0]
                && e.hi[0] >= lo[0]
                && e.lo[1] <= hi[1]
                && e.hi[1] >= lo[1]
                && e.lo[2] <= hi[2]
                && e.hi[2] >= lo[2]
        })
        .collect()
}

fn mark_cut_curve(target: &mut EditMesh, faces: &[i32], source: &BTreeMap<i32, SourceKey>) {
    for &g in faces {
        let Some(src_g) = source.get(&g) else {
            continue;
        };
        let ng = face_normal(target, g);
        for h in target.face_halves(g) {
            let twin = target.h_face[(h ^ 1) as usize];
            let Some(other) = source.get(&twin) else {
                continue;
            };
            if other.operand == src_g.operand {
                continue;
            }
            if dot(ng, face_normal(target, twin)) > CREASE_COS {
                continue;
            }
            let e = (h >> 1) as usize;
            target.e_flags[e] = merge_flags(target.e_flags[e], EDGE_SHARP);
        }
    }
}

struct WrittenPiece {
    faces: Vec<i32>,
    source: BTreeMap<i32, SourceKey>,
}

#[allow(clippy::too_many_arguments)]
fn write_output(
    target: &mut EditMesh,
    output: &EditMesh,
    provenance: &[(u8, i32, i32)],
    sources: &[&EditMesh; 2],
    triangles: &[Vec<Option<Vec<[i32; 3]>>>; 2],
    tolerance: f64,
    relabeled: bool,
) -> Result<WrittenPiece, BooleanFullError> {
    // Merge name tables in inputs' own order so tables never depend on output face order.
    for (operand, src) in sources.iter().enumerate() {
        for name in &src.material_names {
            target.name_index_material(name);
        }
        for name in &src.tag_names {
            target.tag_index(name, true);
        }
        if operand == 1 && relabeled {
            continue;
        }
        for name in src.label_names.iter().skip(1) {
            target.name_index_label(name);
        }
        for name in src.role_names.iter().skip(1) {
            target.name_index_role(name);
        }
    }

    let p0 = sources[0].domain_patch_count();
    let p1 = sources[1].domain_patch_count();
    let patch_offsets = [0i32, p0 as i32];
    target.patch_count = p0 + p1;
    let src_channels: [Vec<CornerChannelKind>; 2] = [
        CornerChannelKind::ALL
            .into_iter()
            .filter(|&k| sources[0].channels[k as usize].is_some())
            .collect(),
        CornerChannelKind::ALL
            .into_iter()
            .filter(|&k| sources[1].channels[k as usize].is_some())
            .collect(),
    ];

    let mut vertex_of: Vec<i32> = vec![NONE; output.vertex_high_water.max(0) as usize];
    for v in output.vertices() {
        let p = output.position(v);
        vertex_of[v as usize] = target
            .add_vertex(p[0], p[1], p[2])
            .map_err(FxemJobError::from_kernel)?;
    }

    let mut flagged_cache: BTreeMap<(u8, i32), Vec<FlaggedEdge>> = BTreeMap::new();
    let mut faces: Vec<i32> = Vec::new();
    let mut source: BTreeMap<i32, SourceKey> = BTreeMap::new();
    let mut mapped_loop: Vec<i32> = Vec::with_capacity(8);

    for (idx, r) in output.faces().into_iter().enumerate() {
        let (operand, sf, tri_idx) = provenance[idx];
        let src = sources[operand as usize];
        mapped_loop.clear();
        for v in output.face_vertices(r) {
            mapped_loop.push(vertex_of[v as usize]);
        }
        let Ok(g) = target.add_face(&mapped_loop, 0) else {
            continue;
        };
        faces.push(g);
        source.insert(g, SourceKey { operand, face: sf });

        let mat_name = src
            .material_names
            .get(src.f_material[sf as usize] as usize)
            .map(String::as_str)
            .unwrap_or("Default");
        target.f_material[g as usize] = target.name_index_material(mat_name);

        let lbl = src.f_label[sf as usize];
        if lbl != 0 && !(operand == 1 && relabeled) {
            if let Some(lname) = src.label_names.get(lbl as usize) {
                target.f_label[g as usize] = target.name_index_label(lname);
            }
            if let Some(rname) = src.role_names.get(src.f_role[sf as usize] as usize) {
                target.f_role[g as usize] = target.name_index_role(rname);
            }
        }
        target.f_flags[g as usize] = src.f_flags[sf as usize];
        for (t, name) in src.tag_names.iter().enumerate() {
            if src.has_tag(sf, t as i32) {
                let tid = target.tag_index(name, true);
                target.add_tag(g, tid);
            }
        }

        let tri_opt = triangles[operand as usize]
            .get(sf as usize)
            .and_then(|o| o.as_ref())
            .and_then(|list| list.get(tri_idx as usize))
            .copied();

        let halves = target.face_halves(g);
        let flagged = flagged_near(
            &mut flagged_cache,
            operand,
            src,
            sf,
            target,
            &halves,
            tolerance,
        );
        let channels = &src_channels[operand as usize];

        if let Some(tri) = tri_opt {
            let c0 = src.position(src.h_vert[tri[0] as usize]);
            let c1 = src.position(src.h_vert[tri[1] as usize]);
            let c2 = src.position(src.h_vert[tri[2] as usize]);
            for &h in &halves {
                let p = target.position(target.h_vert[h as usize]);
                let q = target.position(target.h_vert[target.h_next[h as usize] as usize]);
                if !channels.is_empty() {
                    let w = barycentric(p, c0, c1, c2);
                    for &kind in channels {
                        let (Some(v0), Some(v1), Some(v2)) = (
                            src.corner(kind, tri[0]),
                            src.corner(kind, tri[1]),
                            src.corner(kind, tri[2]),
                        ) else {
                            continue;
                        };
                        let dim = kind.dim();
                        if kind == CornerChannelKind::Domain {
                            if (v0[0] - v1[0]).abs() > 0.5 || (v1[0] - v2[0]).abs() > 0.5 {
                                continue;
                            }
                            let pid = v0[0].round() as i32 + patch_offsets[operand as usize];
                            let u = ((v0[1] as f64) * w[0]
                                + (v1[1] as f64) * w[1]
                                + (v2[1] as f64) * w[2]) as f32;
                            let v = ((v0[2] as f64) * w[0]
                                + (v1[2] as f64) * w[1]
                                + (v2[2] as f64) * w[2]) as f32;
                            target.set_corner(kind, h, &[pid as f32, u, v]);
                            continue;
                        }
                        let mut val = [0.0f32; 4];
                        for i in 0..dim {
                            val[i] = ((v0[i] as f64) * w[0]
                                + (v1[i] as f64) * w[1]
                                + (v2[i] as f64) * w[2])
                                as f32;
                        }
                        target.set_corner(kind, h, &val[..dim]);
                    }
                }
                for edge in &flagged {
                    if on_segment(p, edge.a, edge.b, tolerance)
                        && on_segment(q, edge.a, edge.b, tolerance)
                    {
                        let e = (h >> 1) as usize;
                        target.e_flags[e] = merge_flags(target.e_flags[e], edge.flags);
                    }
                }
            }
        } else {
            for &h in &halves {
                let p = target.position(target.h_vert[h as usize]);
                let q = target.position(target.h_vert[target.h_next[h as usize] as usize]);
                for edge in &flagged {
                    if on_segment(p, edge.a, edge.b, tolerance)
                        && on_segment(q, edge.a, edge.b, tolerance)
                    {
                        let e = (h >> 1) as usize;
                        target.e_flags[e] = merge_flags(target.e_flags[e], edge.flags);
                    }
                }
            }
        }
    }

    mark_cut_curve(target, &faces, &source);
    Ok(WrittenPiece { faces, source })
}

// ---- 4. Hole Cutting (regionLoops, planeAxes, bisectMesh, cutHoles) -----------------------

fn region_loops(mesh: &EditMesh, faces: &BTreeSet<i32>) -> Option<Vec<Vec<i32>>> {
    let mut boundary: Vec<i32> = Vec::new();
    for &f in faces {
        for h in mesh.face_halves(f) {
            if !faces.contains(&mesh.h_face[(h ^ 1) as usize]) {
                boundary.push(h);
            }
        }
    }
    boundary.sort_unstable();
    let is_boundary: BTreeSet<i32> = boundary.iter().copied().collect();
    let mut seen: BTreeSet<i32> = BTreeSet::new();
    let mut loops: Vec<Vec<i32>> = Vec::new();
    let guard_limit = boundary.len() + faces.len() * 8;

    for &first in &boundary {
        if seen.contains(&first) {
            continue;
        }
        let mut path: Vec<i32> = Vec::new();
        let mut at: BTreeMap<i32, usize> = BTreeMap::new();
        let mut h = first;
        while !seen.contains(&h) {
            seen.insert(h);
            let v = mesh.h_vert[h as usize];
            if let Some(earlier) = at.get(&v).copied() {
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
                if guard > guard_limit {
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

fn plane_axes(n: Vec3) -> [Vec3; 2] {
    let axes = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    let mut ranked: Vec<(usize, f64)> = axes
        .iter()
        .enumerate()
        .map(|(i, &a)| (i, dot(a, n).abs()))
        .collect();
    ranked.sort_by(|x, y| x.1.total_cmp(&y.1).then_with(|| x.0.cmp(&y.0)));
    let a0 = axes[ranked[0].0];
    let d0 = dot(a0, n);
    let e1 = normalize(sub(a0, [n[0] * d0, n[1] * d0, n[2] * d0]));
    let e2 = normalize(cross(n, e1));
    [e1, e2]
}

#[inline]
fn dist_sign(d: f64) -> i8 {
    if d > 0.0 {
        1
    } else if d < 0.0 {
        -1
    } else {
        0
    }
}

/// Exact translation of `cut.ts::bisectMesh(mesh, plane, tolerance, only)`.
fn bisect_mesh_within(
    mesh: &mut EditMesh,
    point: Vec3,
    normal: Vec3,
    tolerance: f64,
    only: &BTreeSet<i32>,
) -> Result<Vec<(i32, Vec<i32>)>, BooleanFullError> {
    let mut distance: BTreeMap<i32, f64> = BTreeMap::new();
    for v in mesh.vertices() {
        let d = dot(sub(mesh.position(v), point), normal);
        distance.insert(v, if d.abs() <= tolerance { 0.0 } else { d });
    }
    let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
    let mut splits: BTreeMap<i32, (i32, f64)> = BTreeMap::new();
    for e in mesh.edges() {
        let [a, b] = mesh.edge_vertices(e);
        let da = distance[&a];
        let db = distance[&b];
        if da * db >= 0.0 {
            continue;
        }
        let fa = mesh.h_face[(e * 2) as usize];
        let fb = mesh.h_face[(e * 2 + 1) as usize];
        if !only.contains(&fa) && !only.contains(&fb) {
            continue;
        }
        let t = da / (da - db);
        let pa = mesh.position(a);
        let pb = mesh.position(b);
        let pm = add(pa, scale(sub(pb, pa), t));
        let nv = mesh
            .add_vertex(pm[0], pm[1], pm[2])
            .map_err(FxemJobError::from_kernel)?;
        parent.insert(nv, (a, b));
        distance.insert(nv, 0.0);
        splits.insert(e, (nv, t));
    }

    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    for f in mesh.faces() {
        let halves = mesh.face_halves(f);
        let mut lp: Vec<CornerSource> = Vec::with_capacity(halves.len() + 2);
        for &h in &halves {
            lp.push(CornerSource::from_corner(mesh.h_vert[h as usize], h));
            if let Some(&(v_mid, t_fwd)) = splits.get(&(h >> 1)) {
                let forward = (h & 1) == 0;
                let t = if forward { t_fwd } else { 1.0 - t_fwd };
                lp.push(CornerSource::from_interp(
                    v_mid,
                    h,
                    mesh.h_next[h as usize],
                    t,
                ));
            }
        }
        let signs: Vec<i8> = lp.iter().map(|c| dist_sign(distance[&c.v])).collect();
        if !(signs.contains(&1) && signs.contains(&-1)) || !only.contains(&f) {
            if lp.len() != halves.len() {
                rewrites.push(FaceRewrite {
                    face: f,
                    loops: vec![lp],
                });
            }
            continue;
        }
        let n = lp.len();
        let crossing = |i: usize| -> bool {
            let mut before = 0i8;
            let mut after = 0i8;
            for k in 1..n {
                if before == 0 {
                    before = signs[(i + n - k) % n];
                }
                if after == 0 {
                    after = signs[(i + k) % n];
                }
                if before != 0 && after != 0 {
                    break;
                }
            }
            before != after
        };
        let direction = cross(normal, face_normal(mesh, f));
        let mut ons: Vec<(usize, f64)> = (0..n)
            .filter(|&i| signs[i] == 0 && crossing(i))
            .map(|i| (i, dot(mesh.position(lp[i].v), direction)))
            .collect();
        ons.sort_by(|p, q| p.1.total_cmp(&q.1).then_with(|| p.0.cmp(&q.0)));

        let mut pieces: Vec<Vec<usize>> = vec![(0..n).collect()];
        let mut k = 0usize;
        while k + 1 < ons.len() {
            let p = ons[k].0;
            let q = ons[k + 1].0;
            let mut next_pieces: Vec<Vec<usize>> = Vec::with_capacity(pieces.len() + 1);
            for piece in pieces {
                let m = piece.len();
                let ip = piece.iter().position(|&x| x == p);
                let iq = piece.iter().position(|&x| x == q);
                let (Some(ip), Some(iq)) = (ip, iq) else {
                    next_pieces.push(piece);
                    continue;
                };
                if (ip + m - iq) % m == 1 || (iq + m - ip) % m == 1 {
                    next_pieces.push(piece);
                    continue;
                }
                let mut first = Vec::new();
                let mut i = ip;
                loop {
                    first.push(piece[i]);
                    if i == iq {
                        break;
                    }
                    i = (i + 1) % m;
                }
                let mut second = Vec::new();
                let mut i = iq;
                loop {
                    second.push(piece[i]);
                    if i == ip {
                        break;
                    }
                    i = (i + 1) % m;
                }
                next_pieces.push(first);
                next_pieces.push(second);
            }
            pieces = next_pieces;
            k += 2;
        }
        rewrites.push(FaceRewrite {
            face: f,
            loops: pieces
                .into_iter()
                .map(|piece| piece.into_iter().map(|i| lp[i].clone()).collect())
                .collect(),
        });
    }

    let created =
        rewrite_faces_with_parent(mesh, &rewrites, &parent).map_err(FxemJobError::from_kernel)?;
    let rewritten = rewrites
        .into_iter()
        .zip(created)
        .map(|(r, faces)| (r.face, faces))
        .collect();
    Ok(rewritten)
}

fn cut_holes(
    mesh: &mut EditMesh,
    faces: &[i32],
    key_map: &BTreeMap<i32, SourceKey>,
    sources: &[&EditMesh; 2],
    tolerance: f64,
) -> Result<BTreeMap<i32, String>, BooleanFullError> {
    let mut keys: BTreeMap<i32, String> = BTreeMap::new();
    let mut bucket: BTreeMap<String, BTreeSet<i32>> = BTreeMap::new();
    for &f in faces {
        let s = key_map[&f];
        let k = format!("{}:{}", s.operand, s.face);
        keys.insert(f, k.clone());
        bucket.entry(k).or_default().insert(f);
    }

    let names: Vec<String> = bucket.keys().cloned().collect();
    for k in names {
        let mut group = bucket.get(&k).cloned().unwrap_or_default();
        let Some(loops) = region_loops(mesh, &group) else {
            continue;
        };
        if loops.len() < 2 {
            continue;
        }
        let mut parts = k.split(':');
        let operand: usize = parts.next().unwrap_or("0").parse().unwrap_or(0);
        let face: i32 = parts.next().unwrap_or("0").parse().unwrap_or(0);
        let src = sources[operand];
        let src_pts: Vec<Vec3> = src
            .face_vertices(face)
            .into_iter()
            .map(|v| src.position(v))
            .collect();
        let n = normalize(newell(&src_pts));
        let [e1, e2] = plane_axes(n);

        let span = |mesh: &EditMesh, axis: Vec3, halves: &[i32]| -> (f64, f64) {
            let mut lo = f64::INFINITY;
            let mut hi = f64::NEG_INFINITY;
            for &h in halves {
                let d = dot(mesh.position(mesh.h_vert[h as usize]), axis);
                lo = lo.min(d);
                hi = hi.max(d);
            }
            (lo, hi)
        };
        let all: Vec<i32> = loops.iter().flat_map(|lp| lp.iter().copied()).collect();
        let (a1, b1) = span(mesh, e1, &all);
        let (a2, b2) = span(mesh, e2, &all);
        let across = if b1 - a1 >= b2 - a2 { e2 } else { e1 };

        let mut holes: Vec<(f64, f64)> = loops
            .iter()
            .filter(|lp| {
                let pts: Vec<Vec3> = lp
                    .iter()
                    .map(|&h| mesh.position(mesh.h_vert[h as usize]))
                    .collect();
                dot(newell(&pts), n) < 0.0
            })
            .map(|lp| span(mesh, across, lp))
            .collect();
        holes.sort_by(|x, y| x.0.total_cmp(&y.0).then_with(|| x.1.total_cmp(&y.1)));

        let mut cuts: Vec<f64> = Vec::new();
        for (lo, hi) in holes {
            if cuts
                .iter()
                .any(|&c| c > lo + tolerance && c < hi - tolerance)
            {
                continue;
            }
            cuts.push((lo + hi) * 0.5);
        }

        for &offset in &cuts {
            let point = [across[0] * offset, across[1] * offset, across[2] * offset];
            let rewritten = bisect_mesh_within(mesh, point, across, tolerance, &group)?;
            let moved: Vec<(i32, String, bool, Vec<i32>)> = rewritten
                .into_iter()
                .map(|(f, created)| {
                    let from = keys.get(&f).cloned().unwrap_or_default();
                    let in_group = group.contains(&f);
                    (f, from, in_group, created)
                })
                .collect();
            let mut next_group = group.clone();
            for (f, from, _, _) in &moved {
                keys.remove(f);
                if let Some(set) = bucket.get_mut(from) {
                    set.remove(f);
                }
                next_group.remove(f);
            }
            for (_, from, in_group, created) in moved {
                for g in created {
                    keys.insert(g, from.clone());
                    if let Some(set) = bucket.get_mut(&from) {
                        set.insert(g);
                    }
                    if in_group {
                        next_group.insert(g);
                    }
                }
            }
            group = next_group;
        }

        for &f in &group {
            let c = face_centroid(mesh, f);
            let mut sig = String::with_capacity(cuts.len());
            for &offset in &cuts {
                sig.push(if dot(c, across) > offset { '+' } else { '-' });
            }
            keys.insert(f, format!("{k}:{sig}"));
        }
    }
    Ok(keys)
}

// ---- 5. Planar Merging by Key + Collinear Vertex Removal (exact parity with planar.ts) ----

fn corners_equal(mesh: &EditMesh, h: i32, k: i32) -> bool {
    for kind in CornerChannelKind::ALL {
        if mesh.channels[kind as usize].is_none() {
            continue;
        }
        match (mesh.corner(kind, h), mesh.corner(kind, k)) {
            (None, None) => {}
            (Some(a), Some(b)) => {
                for i in 0..a.len() {
                    if ((a[i] as f64) - (b[i] as f64)).abs() > VALUE_TOLERANCE {
                        return false;
                    }
                }
            }
            _ => return false,
        }
    }
    true
}

fn corners_linear(mesh: &EditMesh, prev: i32, at: i32, next: i32, t: f64) -> bool {
    for kind in CornerChannelKind::ALL {
        if mesh.channels[kind as usize].is_none() {
            continue;
        }
        let a = mesh.corner(kind, prev);
        let m = mesh.corner(kind, at);
        let b = mesh.corner(kind, next);
        match (a, m, b) {
            (Some(a), Some(m), Some(b)) => {
                for i in 0..m.len() {
                    let expected = (a[i] as f64) + ((b[i] as f64) - (a[i] as f64)) * t;
                    if ((m[i] as f64) - expected).abs() > VALUE_TOLERANCE {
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

fn planar_joinable(
    mesh: &EditMesh,
    g: i32,
    group: &BTreeSet<i32>,
    group_vertices: &BTreeSet<i32>,
    plane_n: Vec3,
    plane_c: Vec3,
    distance: f64,
) -> bool {
    if dot(face_normal(mesh, g), plane_n) <= 0.0 {
        return false;
    }
    let halves = mesh.face_halves(g);
    for &h in &halves {
        if dot(
            sub(mesh.position(mesh.h_vert[h as usize]), plane_c),
            plane_n,
        )
        .abs()
            > distance
        {
            return false;
        }
    }
    let shared: Vec<bool> = halves
        .iter()
        .map(|&h| group.contains(&mesh.h_face[(h ^ 1) as usize]))
        .collect();
    let runs = (0..shared.len())
        .filter(|&i| shared[i] && !shared[(i + shared.len() - 1) % shared.len()])
        .count();
    if runs != 1 || shared.iter().all(|&s| s) {
        return false;
    }
    let mut on_path: BTreeSet<i32> = BTreeSet::new();
    for (i, &h) in halves.iter().enumerate() {
        if !shared[i] {
            continue;
        }
        if mesh.e_flags[(h >> 1) as usize] != 0 {
            return false;
        }
        let twin = h ^ 1;
        if !corners_equal(mesh, h, mesh.h_next[twin as usize]) {
            return false;
        }
        if !corners_equal(mesh, mesh.h_next[h as usize], twin) {
            return false;
        }
        on_path.insert(mesh.h_vert[h as usize]);
        on_path.insert(mesh.h_vert[twin as usize]);
    }
    for &h in &halves {
        let v = mesh.h_vert[h as usize];
        if !on_path.contains(&v) && group_vertices.contains(&v) {
            return false;
        }
    }
    true
}

fn planar_boundary_loop(mesh: &EditMesh, group: &[i32]) -> Option<Vec<CornerSource>> {
    let inside: BTreeSet<i32> = group.iter().copied().collect();
    let mut start_of: BTreeMap<i32, i32> = BTreeMap::new();
    for &f in group {
        for h in mesh.face_halves(f) {
            if inside.contains(&mesh.h_face[(h ^ 1) as usize]) {
                continue;
            }
            let v = mesh.h_vert[h as usize];
            if start_of.insert(v, h).is_some() {
                return None;
            }
        }
    }
    let first = *start_of.values().min()?;
    let mut lp: Vec<CornerSource> = Vec::with_capacity(start_of.len());
    let mut h = first;
    while lp.len() <= start_of.len() {
        let v = mesh.h_vert[h as usize];
        lp.push(CornerSource::from_corner(v, h));
        let nxt_v = mesh.h_vert[mesh.h_next[h as usize] as usize];
        let Some(&nh) = start_of.get(&nxt_v) else {
            return None;
        };
        h = nh;
        if h == first {
            break;
        }
    }
    if lp.len() == start_of.len() && lp.len() >= 3 {
        Some(lp)
    } else {
        None
    }
}

fn remove_collinear_with_origin(
    mesh: &mut EditMesh,
    faces: &[i32],
    distance: f64,
    origin: &mut BTreeMap<i32, i32>,
) -> Result<usize, BooleanFullError> {
    let mut removed = 0usize;
    let mut current: BTreeSet<i32> = faces.iter().copied().collect();
    let d2 = distance * distance;

    for _pass in 0..64 {
        let mut around: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
        for f in mesh.faces() {
            for h in mesh.face_halves(f) {
                around.entry(mesh.h_vert[h as usize]).or_default().push(h);
            }
        }
        let mut touched: BTreeSet<i32> = BTreeSet::new();
        let mut drops: BTreeMap<i32, BTreeSet<i32>> = BTreeMap::new();
        let mut joined: Vec<(i32, i32, u8)> = Vec::new();

        let mut candidates: BTreeSet<i32> = BTreeSet::new();
        for &f in &current {
            if mesh.is_face_alive(f) {
                for v in mesh.face_vertices(f) {
                    candidates.insert(v);
                }
            }
        }

        for v in candidates {
            if touched.contains(&v) {
                continue;
            }
            let Some(corners) = around.get(&v) else {
                continue;
            };
            if corners.is_empty() || corners.len() > 2 {
                continue;
            }
            if !corners
                .iter()
                .all(|&h| current.contains(&mesh.h_face[h as usize]))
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
            let a = it.next().unwrap();
            let b = it.next().unwrap();
            if touched.contains(&a) || touched.contains(&b) || mesh.find_half(a, b) != NONE {
                continue;
            }
            let pa = mesh.position(a);
            let pb = mesh.position(b);
            let pv = mesh.position(v);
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
            if dot(off, off) > d2 {
                continue;
            }
            let ha = mesh.find_half(a, v);
            let hb = mesh.find_half(v, b);
            if ha == NONE || hb == NONE {
                continue;
            }
            let flags_a = mesh.e_flags[(ha >> 1) as usize];
            if flags_a != mesh.e_flags[(hb >> 1) as usize] {
                continue;
            }
            let fits = corners.iter().all(|&h| {
                let f = mesh.h_face[h as usize];
                let len = mesh.f_len[f as usize] as usize;
                let dropping = drops.get(&f).map_or(0, |s| s.len());
                if len.saturating_sub(dropping) <= 3 {
                    return false;
                }
                let prev = mesh.h_prev[h as usize];
                let next = mesh.h_next[h as usize];
                let along = mesh.h_vert[prev as usize];
                corners_linear(mesh, prev, h, next, if along == a { t } else { 1.0 - t })
            });
            if !fits {
                continue;
            }
            for &h in corners {
                drops.entry(mesh.h_face[h as usize]).or_default().insert(v);
            }
            joined.push((a, b, flags_a));
            touched.insert(v);
            touched.insert(a);
            touched.insert(b);
        }

        if drops.is_empty() {
            break;
        }
        let rewrites: Vec<FaceRewrite> = drops
            .iter()
            .map(|(&face, verts)| {
                let lp = mesh
                    .face_halves(face)
                    .into_iter()
                    .filter(|&h| !verts.contains(&mesh.h_vert[h as usize]))
                    .map(|h| CornerSource::from_corner(mesh.h_vert[h as usize], h))
                    .collect();
                FaceRewrite {
                    face,
                    loops: vec![lp],
                }
            })
            .collect();
        let created = rewrite_faces(mesh, &rewrites).map_err(FxemJobError::from_kernel)?;
        for &(a, b, flags) in &joined {
            let h = mesh.find_half(a, b);
            if h != NONE {
                mesh.e_flags[(h >> 1) as usize] = flags;
            }
        }
        let from: Vec<i32> = rewrites
            .iter()
            .map(|rw| origin.get(&rw.face).copied().unwrap_or(rw.face))
            .collect();
        for rw in &rewrites {
            current.remove(&rw.face);
            origin.remove(&rw.face);
        }
        for (i, list) in created.iter().enumerate() {
            if let Some(&g) = list.first() {
                current.insert(g);
                origin.insert(g, from[i]);
            }
        }
        let mut dropped: BTreeSet<i32> = BTreeSet::new();
        for vs in drops.values() {
            dropped.extend(vs.iter().copied());
        }
        for v in &dropped {
            mesh.remove_vertex(*v);
        }
        removed += dropped.len();
    }
    Ok(removed)
}

struct PlanarMergeOutcome {
    faces: Vec<i32>,
    origin: BTreeMap<i32, i32>,
    merged: usize,
    removed_vertices: usize,
}

fn merge_planar_by_key(
    mesh: &mut EditMesh,
    faces: &[i32],
    keys: &BTreeMap<i32, String>,
    distance: f64,
) -> Result<PlanarMergeOutcome, BooleanFullError> {
    let candidates: BTreeSet<i32> = faces.iter().copied().collect();
    let mut order: Vec<(i32, f64)> = faces
        .iter()
        .copied()
        .filter(|&f| mesh.is_face_alive(f))
        .map(|f| (f, face_area(mesh, f)))
        .collect();
    order.sort_by(|x, y| y.1.total_cmp(&x.1).then_with(|| x.0.cmp(&y.0)));

    let mut assigned: BTreeSet<i32> = BTreeSet::new();
    let mut groups: Vec<Vec<i32>> = Vec::new();

    for (seed, _) in order {
        if assigned.contains(&seed) {
            continue;
        }
        let plane_n = face_normal(mesh, seed);
        let plane_c = face_centroid(mesh, seed);
        let k = &keys[&seed];
        let mut group: BTreeSet<i32> = BTreeSet::from([seed]);
        let mut group_verts: BTreeSet<i32> = mesh.face_vertices(seed).into_iter().collect();
        assigned.insert(seed);

        let mut queue: VecDeque<i32> = VecDeque::new();
        for h in mesh.face_halves(seed) {
            let nb = mesh.h_face[(h ^ 1) as usize];
            if nb != NONE && !assigned.contains(&nb) && candidates.contains(&nb) && &keys[&nb] == k
            {
                queue.push_back(nb);
            }
        }
        while let Some(g) = queue.pop_front() {
            if assigned.contains(&g) {
                continue;
            }
            if !planar_joinable(mesh, g, &group, &group_verts, plane_n, plane_c, distance) {
                continue;
            }
            group.insert(g);
            assigned.insert(g);
            for v in mesh.face_vertices(g) {
                group_verts.insert(v);
            }
            for h in mesh.face_halves(g) {
                let nb = mesh.h_face[(h ^ 1) as usize];
                if nb != NONE
                    && !assigned.contains(&nb)
                    && candidates.contains(&nb)
                    && &keys[&nb] == k
                {
                    queue.push_back(nb);
                }
            }
        }
        groups.push(group.into_iter().collect());
    }

    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    let mut merged = 0usize;
    let mut kept: Vec<i32> = Vec::new();
    let mut interior: HashSet<i32> = HashSet::new();

    for group in groups {
        if group.len() == 1 {
            kept.push(group[0]);
            continue;
        }
        let Some(lp) = planar_boundary_loop(mesh, &group) else {
            return Err(FxemJobError {
                code: "model-degenerate",
                message: "every merged planar group has one boundary loop".to_string(),
                detail_json: format!("{{\"faces\":{}}}", group.len()),
                hint: None,
            });
        };
        for &f in &group {
            for v in mesh.face_vertices(f) {
                interior.insert(v);
            }
        }
        rewrites.push(FaceRewrite {
            face: group[0],
            loops: vec![lp],
        });
        merged += 1;
        for &f in &group[1..] {
            rewrites.push(FaceRewrite {
                face: f,
                loops: Vec::new(),
            });
        }
    }

    let mut origin: BTreeMap<i32, i32> = BTreeMap::new();
    for f in kept {
        origin.insert(f, f);
    }
    if !rewrites.is_empty() {
        let created = rewrite_faces(mesh, &rewrites).map_err(FxemJobError::from_kernel)?;
        for (rw, list) in rewrites.iter().zip(created.iter()) {
            if let Some(&g) = list.first() {
                origin.insert(g, rw.face);
            }
        }
        remove_isolated_vertices(mesh, interior);
    }

    let before_collinear: Vec<i32> = origin.keys().copied().collect();
    let removed_vertices =
        remove_collinear_with_origin(mesh, &before_collinear, distance, &mut origin)?;
    let out_faces: Vec<i32> = origin.keys().copied().collect();
    Ok(PlanarMergeOutcome {
        faces: out_faces,
        origin,
        merged,
        removed_vertices,
    })
}

// ---- 6. Float Operand Helper --------------------------------------------------------------

fn resolve_label_id(mesh: &mut EditMesh, options: &BooleanFullOptions) -> i32 {
    if options.label_id != 0 {
        options.label_id
    } else if let Some(ref name) = options.label {
        if !name.is_empty() {
            mesh.name_index_label(name)
        } else {
            0
        }
    } else {
        0
    }
}

fn resolve_tag_id(mesh: &mut EditMesh, options: &BooleanFullOptions) -> i32 {
    if options.tag_id >= 0 {
        options.tag_id
    } else if let Some(ref name) = options.tag {
        if !name.is_empty() {
            mesh.tag_index(name, true)
        } else {
            -1
        }
    } else {
        -1
    }
}

fn count_boundary_and_seam_edges(mesh: &EditMesh) -> (usize, usize) {
    let mut boundary = 0usize;
    let mut seam = 0usize;
    for e in mesh.edges() {
        if mesh.is_boundary_edge(e) {
            boundary += 1;
        }
        if (mesh.e_flags[e as usize] & EDGE_SEAM) != 0 {
            seam += 1;
        }
    }
    (boundary, seam)
}

fn float_operand(
    target: &mut EditMesh,
    operand: &EditMesh,
    op: BooleanJobOp,
    options: &BooleanFullOptions,
) -> Result<BooleanFullReport, BooleanFullError> {
    let before: BTreeSet<i32> = target.faces().into_iter().collect();
    let label_id = resolve_label_id(target, options);
    let tag_id = resolve_tag_id(target, options);
    let added_count = append_mesh(
        target,
        operand,
        [0.0, 0.0, 0.0],
        Attribution {
            label: label_id,
            material: 0,
            tag: tag_id,
        },
    )
    .map_err(FxemJobError::from_kernel)?;
    let mat_idx = options
        .material
        .as_deref()
        .map(|name| target.name_index_material(name));
    for f in target.faces() {
        if before.contains(&f) {
            continue;
        }
        target.f_flags[f as usize] |= FACE_FLOAT;
        if let Some(m) = mat_idx {
            target.f_material[f as usize] = m;
        }
    }
    let mut roles = BTreeMap::new();
    roles.insert("float".to_string(), added_count);
    let (boundary_edges, seam_edges) = count_boundary_and_seam_edges(target);
    Ok(BooleanFullReport {
        operation: op_name(op),
        status: "ok",
        roles,
        work_spent: 0.0,
        metrics: BTreeMap::new(),
        locations: Vec::new(),
        diagnostics: Vec::new(),
        unset_channels: Vec::new(),
        created_faces: added_count,
        removed_faces: 0,
        boundary_edges,
        seam_edges,
    })
}

// ---- 7. Main Full-Contract Entrypoint (`boolean_op_full`) ---------------------------------

struct PieceResult {
    faces: Vec<i32>,
    source: BTreeMap<i32, SourceKey>,
}

fn parse_source_key(k: &str) -> SourceKey {
    let mut parts = k.split(':');
    let operand = parts.next().and_then(|s| s.parse::<u8>().ok()).unwrap_or(0);
    let face = parts
        .next()
        .and_then(|s| s.parse::<i32>().ok())
        .unwrap_or(0);
    SourceKey { operand, face }
}

/// Full-contract boolean operator matching 100% of `packages/modeling/src/boolean.ts::booleanOp`.
///
/// Mutates `target` atomically only when the operation succeeds (or is accepted as partial).
/// On any failure, `target` is left completely untouched.
pub fn boolean_op_full(
    target: &mut EditMesh,
    operand: Option<&EditMesh>,
    op: BooleanJobOp,
    options: &BooleanFullOptions,
) -> Result<BooleanFullReport, BooleanFullError> {
    if !options.tolerance.is_finite() || options.tolerance <= 0.0 {
        return Err(FxemJobError::invalid_arg(
            "tolerance is a positive number",
            format!("{{\"tolerance\":{}}}", json_f64(options.tolerance)),
            None,
        ));
    }

    let op_str = op_name(op);
    let is_selector_operand = options.operand_faces.is_some();

    let (mut a, mut b) = if let Some(ref sel_faces) = options.operand_faces {
        let tool_i32: Vec<i32> = sel_faces
            .iter()
            .filter_map(|&f| i32::try_from(f).ok())
            .collect();
        let tool_set: BTreeSet<i32> = tool_i32.iter().copied().collect();
        let keep_a: Vec<i32> = target
            .faces()
            .into_iter()
            .filter(|f| !tool_set.contains(f))
            .collect();
        (
            extract_faces_i32(target, &keep_a),
            extract_faces_i32(target, &tool_i32),
        )
    } else {
        let Some(op_mesh) = operand else {
            return Err(FxemJobError::invalid_arg(
                "boolean requires an operand mesh or operandFaces",
                "{}".to_string(),
                None,
            ));
        };
        let mut b_mesh = op_mesh.clone();
        if let Some(t) = options.translate {
            if !t.iter().all(|c| c.is_finite()) {
                return Err(FxemJobError::invalid_arg(
                    "translate is three finite numbers",
                    format!("{{\"translate\":{}}}", json_vec3(t)),
                    None,
                ));
            }
            for v in b_mesh.vertices() {
                let p = b_mesh.position(v);
                b_mesh.set_position(v, p[0] + t[0], p[1] + t[1], p[2] + t[2]);
            }
        }
        (target.clone(), b_mesh)
    };

    if let Some(ref bad_details) = options.invalid_details {
        return Err(FxemJobError::invalid_arg(
            "details is 'weld', 'float' or 'omit'",
            format!("{{\"details\":{}}}", json_escape(bad_details)),
            None,
        ));
    }

    let details = options.details;
    if details != BooleanDetailsMode::Weld
        && matches!(op, BooleanJobOp::Intersection | BooleanJobOp::Split)
    {
        return Err(FxemJobError::invalid_arg(
            "details joins a union or a difference",
            format!(
                "{{\"operation\":{},\"details\":{}}}",
                json_escape(op_str),
                json_escape(details.as_str()),
            ),
            None,
        ));
    }
    if details != BooleanDetailsMode::Weld && is_selector_operand {
        return Err(FxemJobError::invalid_arg(
            "details joins a session or FXEM operand",
            format!("{{\"details\":{}}}", json_escape(details.as_str())),
            Some(
                "build the detail in its own session, mark it with markRole, and join that session"
                    .to_string(),
            ),
        ));
    }

    let mut diagnostics: Vec<BooleanDiagnostic> = Vec::new();

    if details != BooleanDetailsMode::Weld && all_detail(&b) && !all_detail(&a) {
        if details == BooleanDetailsMode::Omit {
            let b_faces = b.face_count();
            diagnostics.push(BooleanDiagnostic {
                severity: "info",
                message: format!("the {op_str} omits a detail operand ({b_faces} faces)"),
                detail_json: format!(
                    "{{\"details\":{},\"faces\":{b_faces}}}",
                    json_escape("omit")
                ),
            });
            let mut roles = BTreeMap::new();
            roles.insert("omitted".to_string(), b_faces);
            let (boundary_edges, seam_edges) = count_boundary_and_seam_edges(target);
            return Ok(BooleanFullReport {
                operation: op_str,
                status: "ok",
                roles,
                work_spent: 0.0,
                metrics: BTreeMap::new(),
                locations: Vec::new(),
                diagnostics,
                unset_channels: Vec::new(),
                created_faces: 0,
                removed_faces: 0,
                boundary_edges,
                seam_edges,
            });
        }
        if op == BooleanJobOp::Union {
            return float_operand(target, &b, op, options);
        }
    }

    // Separate floating faces (`FACE_FLOAT`) into passenger shells.
    let floats_a = floating_faces(&a);
    let floats_b = floating_faces(&b);
    let mut passengers: Vec<EditMesh> = Vec::new();
    if !floats_a.is_empty() {
        passengers.push(extract_faces_i32(&a, &floats_a));
        let keep_a = without_faces(&a, &floats_a);
        a = extract_faces_i32(&a, &keep_a);
    }
    if !floats_b.is_empty() {
        if op == BooleanJobOp::Union && floats_b.len() == b.face_count() {
            append_mesh(
                target,
                &b,
                [0.0, 0.0, 0.0],
                Attribution {
                    label: 0,
                    material: 0,
                    tag: -1,
                },
            )
            .map_err(FxemJobError::from_kernel)?;
            let mut roles = BTreeMap::new();
            roles.insert("float".to_string(), floats_b.len());
            let (boundary_edges, seam_edges) = count_boundary_and_seam_edges(target);
            return Ok(BooleanFullReport {
                operation: op_str,
                status: "ok",
                roles,
                work_spent: 0.0,
                metrics: BTreeMap::new(),
                locations: Vec::new(),
                diagnostics: Vec::new(),
                unset_channels: Vec::new(),
                created_faces: floats_b.len(),
                removed_faces: 0,
                boundary_edges,
                seam_edges,
            });
        }
        if op == BooleanJobOp::Union {
            passengers.push(extract_faces_i32(&b, &floats_b));
        }
        let keep_b = without_faces(&b, &floats_b);
        b = extract_faces_i32(&b, &keep_b);
    }

    for (which, solid, floats) in [("target", &a, &floats_a), ("operand", &b, &floats_b)] {
        if solid.face_count() == 0 && !floats.is_empty() {
            return Err(FxemJobError {
                code: "model-precondition",
                message: format!("the {which} has a solid (non-floating) part to {op_str}"),
                detail_json: format!(
                    "{{\"operand\":{},\"floatingFaces\":{}}}",
                    json_escape(which),
                    floats.len(),
                ),
                hint: Some(
                    "only floating detail shells remain: unfloat them with m.markFloat(sel.all(), false), or join a solid first"
                        .to_string(),
                ),
            });
        }
    }

    if let Some(sl) = options.slivers {
        if !sl.is_finite() || sl < 0.0 {
            return Err(FxemJobError::invalid_arg(
                "slivers is a finite width >= 0",
                format!("{{\"slivers\":{}}}", json_f64(sl)),
                None,
            ));
        }
    }

    if op == BooleanJobOp::Union && closed_check(&b, "operand").is_ok() {
        if let Some(solid) = without_covered_cavities(&a, &b, options.tolerance) {
            b = solid;
        }
    }

    for (which, m) in [("target", &a), ("operand", &b)] {
        closed_check(m, which)?;
        component_check(m, which, options.tolerance, options.work_budget)?;
    }

    // Canonicalize in memory (zero FXEM roundtrip, exact canonical vertex/face ordering).
    let src_a = compact_edit_mesh(&a).mesh;
    let src_b = compact_edit_mesh(&b).mesh;
    let sources: [&EditMesh; 2] = [&src_a, &src_b];

    let job = run_boolean_job(&src_a, &src_b, op, options.tolerance, options.work_budget)
        .map_err(|e| map_boolean_error(e, options.work_budget))?;

    let mut metrics: BTreeMap<String, f64> = BTreeMap::new();
    metrics.insert("inputTriangles".to_string(), job.input_triangles as f64);
    metrics.insert("toolComponents".to_string(), job.tool_components as f64);

    let prefixes: &[&str] = if job.outputs.len() == 1 {
        &[""]
    } else {
        &["difference.", "intersection."]
    };

    let mut locations: Vec<BooleanFullLocation> = Vec::new();
    let mut raw_broken = false;
    let mut compacted_outputs: Vec<(EditMesh, Vec<(u8, i32, i32)>)> =
        Vec::with_capacity(job.outputs.len());

    for (k, out_m) in job.outputs.into_iter().enumerate() {
        if out_m.metrics.open_edges > 0 || out_m.metrics.non_manifold > 0 {
            raw_broken = true;
        }
        let live = out_m.mesh.faces();
        let mut face_to_live = vec![usize::MAX; out_m.mesh.face_high_water.max(0) as usize];
        for (i, &f) in live.iter().enumerate() {
            face_to_live[f as usize] = i;
        }
        let compacted = compact_edit_mesh(&out_m.mesh);
        let out_faces = compacted.mesh.face_count();
        let mut prov = Vec::with_capacity(out_faces);
        for &orig_u in compacted.face_map.iter().take(out_faces) {
            let orig = orig_u as usize;
            let entry = if orig < face_to_live.len() {
                let li = face_to_live[orig];
                if li < out_m.provenance.len() {
                    out_m.provenance[li]
                } else {
                    (0, 0, 0)
                }
            } else {
                (0, 0, 0)
            };
            prov.push(entry);
        }
        compacted_outputs.push((compacted.mesh, prov));

        let p = prefixes.get(k).copied().unwrap_or("");
        let m = &out_m.metrics;
        metrics.insert(format!("{p}treeNodes"), m.tree_nodes as f64);
        metrics.insert(format!("{p}fragments"), m.fragments as f64);
        metrics.insert(format!("{p}faces"), m.faces as f64);
        metrics.insert(format!("{p}welded"), m.welded as f64);
        metrics.insert(format!("{p}slivers"), m.slivers as f64);
        metrics.insert(format!("{p}collapsed"), m.collapsed as f64);
        metrics.insert(format!("{p}tJunctions"), m.t_junctions as f64);
        metrics.insert(format!("{p}nonManifold"), m.non_manifold as f64);
        metrics.insert(format!("{p}openEdges"), m.open_edges as f64);
        metrics.insert(format!("{p}attempts"), m.attempts as f64);

        for loc in out_m.locations {
            if locations.len() >= BOOLEAN_MAX_LOCATIONS {
                break;
            }
            let reason = if loc.reason == 0 {
                "open-edge"
            } else {
                "non-manifold-edge"
            };
            locations.push(BooleanFullLocation {
                reason,
                position: loc.position,
                detail_json: Some(format!("{{\"output\":{}}}", loc.output)),
            });
        }
    }

    let triangles: [Vec<Option<Vec<[i32; 3]>>>; 2] = [job_triangles(&src_a), job_triangles(&src_b)];

    // Prepare clean output mesh retaining target's name tables, active corner channels, and
    // exact post-removal free-list order matching `syncRustToTs(target, next)` followed by
    // removing all faces and vertices.
    let mut next = EditMesh::new();
    next.tag_names = target.tag_names.clone();
    next.label_names = target.label_names.clone();
    next.role_names = target.role_names.clone();
    next.material_names = target.material_names.clone();
    next.reserve_tag_words(target.tag_words);
    let mut v_map = vec![NONE; target.vertex_high_water.max(0) as usize];
    for v in target.vertices() {
        let p = target.position(v);
        if let Ok(nv) = next.add_vertex(p[0], p[1], p[2]) {
            v_map[v as usize] = nv;
        }
    }
    for kind in CornerChannelKind::ALL {
        if target.channels[kind as usize].is_some() {
            next.ensure_channel(kind);
        }
    }
    let mut tmp_loop: Vec<i32> = Vec::with_capacity(8);
    for f in target.faces() {
        tmp_loop.clear();
        for v in target.face_vertices(f) {
            tmp_loop.push(v_map[v as usize]);
        }
        let _ = next.add_face(&tmp_loop, 0);
    }
    for f in next.faces() {
        next.remove_face(f);
    }
    for v in next.vertices() {
        next.remove_vertex(v);
    }

    let label_id = resolve_label_id(&mut next, options);
    let tag_id = resolve_tag_id(&mut next, options);
    let relabeled = label_id != 0;

    let sliver_width = options
        .slivers
        .unwrap_or_else(|| SLIVER_SIZE * diagonal_of(&[&src_a, &src_b]));

    let mut pieces: Vec<PieceResult> = Vec::with_capacity(compacted_outputs.len());
    let mut merged_groups = 0usize;
    let mut removed_vertices = 0usize;
    let mut collapsed_slivers = 0usize;

    for (out_mesh, prov) in &compacted_outputs {
        let written = write_output(
            &mut next,
            out_mesh,
            prov,
            &sources,
            &triangles,
            options.tolerance,
            relabeled,
        )?;
        let mut keys = cut_holes(
            &mut next,
            &written.faces,
            &written.source,
            &sources,
            options.tolerance,
        )?;
        let mut current: Vec<i32> = keys.keys().copied().collect();
        for _pass in 0..4 {
            let merged = merge_planar_by_key(&mut next, &current, &keys, options.tolerance * 10.0)?;
            merged_groups += merged.merged;
            removed_vertices += merged.removed_vertices;
            let mut rekeyed: BTreeMap<i32, String> = BTreeMap::new();
            for (f, from) in merged.origin {
                if let Some(val) = keys.get(&from) {
                    rekeyed.insert(f, val.clone());
                }
            }
            keys = rekeyed;
            current = merged.faces;
            if merged.merged == 0 {
                break;
            }
        }
        let keyed_for_sliver = keys.clone();
        let src_ref = &sources;
        let tol = options.tolerance;
        let (collapsed, sliver_origin) = collapse_slivers_with_origin(
            &mut next,
            &current,
            |f| {
                let sk = keyed_for_sliver
                    .get(&f)
                    .map(|k| parse_source_key(k))
                    .unwrap_or(SourceKey {
                        operand: 0,
                        face: 0,
                    });
                let src = src_ref[sk.operand as usize];
                let pts: Vec<Vec3> = src
                    .face_vertices(sk.face)
                    .into_iter()
                    .map(|v| src.position(v))
                    .collect();
                let across = loop_width(&pts);
                (4.0 * tol).max(sliver_width.min(SLIVER_SHARE * across))
            },
            tol,
        )
        .map_err(FxemJobError::from_kernel)?;
        collapsed_slivers += collapsed;

        let mut source: BTreeMap<i32, SourceKey> = BTreeMap::new();
        let mut final_faces: Vec<i32> = Vec::with_capacity(sliver_origin.len());
        for (f, from) in sliver_origin {
            if let Some(k) = keyed_for_sliver.get(&from) {
                source.insert(f, parse_source_key(k));
                final_faces.push(f);
            }
        }
        if collapsed > 0 {
            mark_cut_curve(&mut next, &final_faces, &source);
        }
        pieces.push(PieceResult {
            faces: final_faces,
            source,
        });
    }

    // Face provenance verification & role/material/label/tag attribution.
    let mut mapped = 0usize;
    let mut total = 0usize;
    let mut cut_sources: BTreeSet<(usize, u8, i32)> = BTreeSet::new();
    let mut survivors: BTreeSet<(usize, u8, i32)> = BTreeSet::new();
    let mut roles: BTreeMap<String, usize> = BTreeMap::new();
    roles.insert("cutB".to_string(), 0);
    let cut_b_role = if label_id == 0 {
        0
    } else {
        next.name_index_role("cutB")
    };
    let piece_role = if label_id == 0 {
        0
    } else {
        next.name_index_role("piece")
    };
    let operand_material = options
        .material
        .as_deref()
        .map(|m| next.name_index_material(m));

    for (index, piece) in pieces.iter().enumerate() {
        let is_piece = op == BooleanJobOp::Split && index == 1;
        for &f in &piece.faces {
            let s = piece.source[&f];
            let src = sources[s.operand as usize];
            total += 1;
            let src_tris = triangles[s.operand as usize]
                .get(s.face as usize)
                .and_then(|o| o.as_deref());
            if on_source_face(&next, f, src, s.face, src_tris, options.tolerance * 10.0) {
                mapped += 1;
            } else if locations.len() < BOOLEAN_MAX_LOCATIONS {
                locations.push(BooleanFullLocation {
                    reason: "unmapped-face",
                    position: face_centroid(&next, f),
                    detail_json: Some(format!("{{\"face\":{f}}}")),
                });
            }
            let on_cut = next.face_halves(f).into_iter().any(|h| {
                let twin = next.h_face[(h ^ 1) as usize];
                piece
                    .source
                    .get(&twin)
                    .is_some_and(|other| other.operand != s.operand)
            });
            survivors.insert((index, s.operand, s.face));
            if on_cut {
                cut_sources.insert((index, s.operand, s.face));
            }
            let role = if is_piece {
                Some("piece")
            } else if s.operand == 1 {
                Some("cutB")
            } else {
                None
            };
            if s.operand == 1 {
                if let Some(mat) = operand_material {
                    next.f_material[f as usize] = mat;
                }
            }
            let Some(rname) = role else {
                continue;
            };
            *roles.entry(rname.to_string()).or_insert(0) += 1;
            if label_id != 0 {
                next.f_label[f as usize] = label_id;
                next.f_role[f as usize] = if rname == "piece" {
                    piece_role
                } else {
                    cut_b_role
                };
            }
            if tag_id >= 0 {
                next.add_tag(f, tag_id);
            }
        }
    }

    // Volume bounds, no-effect, and degenerate checks.
    let src_a_faces = src_a.faces();
    let src_b_faces = src_b.faces();
    let volume_a = faces_volume(&src_a, &src_a_faces);
    let volume_b = faces_volume(&src_b, &src_b_faces);
    let slack =
        options.tolerance * (faces_area(&src_a, &src_a_faces) + faces_area(&src_b, &src_b_faces));
    let volumes: Vec<f64> = pieces
        .iter()
        .map(|p| faces_volume(&next, &p.faces))
        .collect();
    let result_volume = volumes.first().copied().unwrap_or(0.0);
    let outside = |v: f64, lo: f64, hi: f64| v < lo - slack || v > hi + slack;

    if matches!(op, BooleanJobOp::Difference | BooleanJobOp::Split)
        && pieces.first().map_or(true, |p| p.faces.is_empty())
    {
        return Err(FxemJobError {
            code: "model-degenerate",
            message: format!("the {op_str} leaves part of the target outside the operand"),
            detail_json: format!(
                "{{\"volume\":{{\"target\":{},\"operand\":{}}}}}",
                json_f64(volume_a),
                json_f64(volume_b),
            ),
            hint: Some(
                "the operand covers the whole target; shrink or move it, or delete the target instead"
                    .to_string(),
            ),
        });
    }

    let make_no_effect = |expected: &str| FxemJobError {
        code: "model-op-no-effect",
        message: expected.to_string(),
        detail_json: format!(
            "{{\"volume\":{{\"target\":{},\"operand\":{}}}}}",
            json_f64(volume_a),
            json_f64(volume_b),
        ),
        hint: Some("move or resize the operand so it overlaps the target".to_string()),
    };

    match op {
        BooleanJobOp::Difference => {
            if *roles.get("cutB").unwrap_or(&0) == 0 {
                return Err(make_no_effect(
                    "the operand removes material from the target",
                ));
            }
            if outside(result_volume, volume_a - volume_b, volume_a) {
                locations.push(BooleanFullLocation {
                    reason: "volume",
                    position: mesh_center(&next),
                    detail_json: Some(format!(
                        "{{\"resultVolume\":{},\"volumeA\":{},\"volumeB\":{}}}",
                        json_f64(result_volume),
                        json_f64(volume_a),
                        json_f64(volume_b),
                    )),
                });
            }
        }
        BooleanJobOp::Union => {
            if outside(result_volume, volume_a.max(volume_b), volume_a + volume_b) {
                locations.push(BooleanFullLocation {
                    reason: "volume",
                    position: mesh_center(&next),
                    detail_json: Some(format!(
                        "{{\"resultVolume\":{},\"volumeA\":{},\"volumeB\":{}}}",
                        json_f64(result_volume),
                        json_f64(volume_a),
                        json_f64(volume_b),
                    )),
                });
            }
        }
        BooleanJobOp::Intersection => {
            if pieces.first().map_or(true, |p| p.faces.is_empty()) {
                return Err(make_no_effect("the operands overlap"));
            }
            if outside(result_volume, 0.0, volume_a.min(volume_b)) {
                locations.push(BooleanFullLocation {
                    reason: "volume",
                    position: mesh_center(&next),
                    detail_json: Some(format!(
                        "{{\"resultVolume\":{},\"volumeA\":{},\"volumeB\":{}}}",
                        json_f64(result_volume),
                        json_f64(volume_a),
                        json_f64(volume_b),
                    )),
                });
            }
        }
        BooleanJobOp::Split => {
            if pieces.get(1).map_or(true, |p| p.faces.is_empty()) {
                return Err(make_no_effect("the operand overlaps the target"));
            }
            let sum = volumes[0] + volumes[1];
            if outside(sum, volume_a, volume_a) {
                locations.push(BooleanFullLocation {
                    reason: "volume",
                    position: mesh_center(&next),
                    detail_json: Some(format!(
                        "{{\"volumes\":[{},{}],\"volumeA\":{}}}",
                        json_f64(volumes[0]),
                        json_f64(volumes[1]),
                        json_f64(volume_a),
                    )),
                });
            }
        }
    }

    // Locality guard: reject any result vertex outside operand bounds.
    if !locations.iter().any(|l| l.reason == "volume") {
        if let Some(stray) = stray_vertex(&next, &sources, op, STRAY_REACH) {
            return Err(FxemJobError {
                code: "model-internal",
                message: "every result vertex lies within the operand bounds".to_string(),
                detail_json: format!(
                    "{{\"guard\":\"locality\",\"operation\":{},\"vertex\":{}}}",
                    json_escape(op_str),
                    json_vec3(stray),
                ),
                hint: None,
            });
        }
    }

    // Record first open boundary edge if none was already logged.
    if !locations.iter().any(|l| l.reason == "open-edge") {
        for e in next.edges() {
            if !next.is_boundary_edge(e) {
                continue;
            }
            let [p, q] = next.edge_vertices(e);
            let pa = next.position(p);
            let pb = next.position(q);
            locations.push(BooleanFullLocation {
                reason: "open-edge",
                position: [
                    (pa[0] + pb[0]) * 0.5,
                    (pa[1] + pb[1]) * 0.5,
                    (pa[2] + pb[2]) * 0.5,
                ],
                detail_json: None,
            });
            break;
        }
    }

    // Reject any remaining face at or below the validator's degenerate-area floor
    // (tolerance^2) so finer-tolerance boolean attempts never return an invalid solid.
    let min_face_area = options.tolerance * options.tolerance;
    for piece in &pieces {
        for &f in &piece.faces {
            let area = face_area(&next, f);
            if area <= min_face_area {
                if locations.len() < BOOLEAN_MAX_LOCATIONS {
                    locations.push(BooleanFullLocation {
                        reason: "degenerate-face",
                        position: face_centroid(&next, f),
                        detail_json: Some(format!("{{\"face\":{f},\"area\":{}}}", json_f64(area))),
                    });
                }
                raw_broken = true;
            }
        }
    }

    let result_faces: usize = pieces.iter().map(|p| p.faces.len()).sum();
    let input_faces = survivors.len();
    metrics.insert("work".to_string(), job.work_spent);
    metrics.insert("inputFaces".to_string(), input_faces as f64);
    metrics.insert("cutFaces".to_string(), cut_sources.len() as f64);
    metrics.insert("resultFaces".to_string(), result_faces as f64);
    metrics.insert("mergedGroups".to_string(), merged_groups as f64);
    metrics.insert("removedVertices".to_string(), removed_vertices as f64);
    metrics.insert("slivers".to_string(), collapsed_slivers as f64);
    metrics.insert("provenanceMapped".to_string(), mapped as f64);
    metrics.insert("provenanceFaces".to_string(), total as f64);

    let status = if raw_broken || !locations.is_empty() {
        "partial"
    } else {
        "ok"
    };
    let summary_json = format!(
        "{{\"operation\":{},\"status\":{},\"backend\":\"ts\",\"quality\":\"baseline\",\"metrics\":{}}}",
        json_escape(op_str),
        json_escape(status),
        format_f64_map(&metrics),
    );

    if status == "partial" {
        let capped: Vec<BooleanFullLocation> = locations
            .iter()
            .take(BOOLEAN_MAX_LOCATIONS)
            .cloned()
            .collect();
        let detail_json = format!(
            "{{\"operation\":{},\"status\":{},\"backend\":\"ts\",\"quality\":\"baseline\",\"metrics\":{},\"locations\":{}}}",
            json_escape(op_str),
            json_escape(status),
            format_f64_map(&metrics),
            format_locations(&capped),
        );
        let broken = locations.is_empty()
            || locations.iter().any(|l| l.reason != "unmapped-face")
            || next.edges().iter().any(|&e| next.is_boundary_edge(e));
        if options.on_partial == BooleanOnPartial::Error || broken {
            return Err(FxemJobError {
                code: "model-partial",
                message: if broken {
                    format!(
                        "the {op_str} result is a closed manifold within the operands' volume bounds"
                    )
                } else {
                    format!(
                        "the {op_str} result is a closed manifold whose faces all map to their sources"
                    )
                },
                detail_json,
                hint: Some(if broken {
                    "inspect detail.locations; the result is open, non-manifold or outside the volume bounds, which onPartial: 'accept' does not keep; adjust the operands (coplanar or touching geometry is the usual cause)".to_string()
                } else {
                    "inspect detail.locations; adjust the operands (coplanar or touching geometry is the usual cause), or pass onPartial: 'accept' to keep the partial result".to_string()
                }),
            });
        }
        diagnostics.push(BooleanDiagnostic {
            severity: "warn",
            message: format!(
                "the {op_str} result is partial: {} location(s) need attention",
                locations.len()
            ),
            detail_json,
        });
    }

    // Warn on corner channels that have unset corners on any resulting solid face.
    let mut unset_channels: Vec<String> = Vec::new();
    for kind in CornerChannelKind::ALL {
        if next.channels[kind as usize].is_none() {
            continue;
        }
        let has_unset = pieces.iter().any(|p| {
            p.faces.iter().any(|&f| {
                next.face_halves(f)
                    .into_iter()
                    .any(|h| next.corner(kind, h).is_none())
            })
        });
        if has_unset {
            unset_channels.push(kind.name().to_string());
        }
    }
    if !unset_channels.is_empty() {
        diagnostics.push(BooleanDiagnostic {
            severity: "warn",
            message: format!(
                "faces without a source value have no {} values; re-project before export",
                unset_channels.join(", ")
            ),
            detail_json: format!("{{\"channels\":{}}}", format_string_array(&unset_channels)),
        });
    }

    diagnostics.push(BooleanDiagnostic {
        severity: "info",
        message: format!("{op_str} ran on the ts backend (baseline)"),
        detail_json: summary_json,
    });

    // Re-append passenger floating shells untouched.
    for shells in &passengers {
        append_mesh(
            &mut next,
            shells,
            [0.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .map_err(FxemJobError::from_kernel)?;
    }

    let removed_faces = target.face_count();
    let created_faces = next.face_count();
    let (boundary_edges, seam_edges) = count_boundary_and_seam_edges(&next);
    *target = next;

    Ok(BooleanFullReport {
        operation: op_str,
        status,
        roles,
        work_spent: job.work_spent,
        metrics,
        locations,
        diagnostics,
        unset_channels,
        created_faces,
        removed_faces,
        boundary_edges,
        seam_edges,
    })
}

// ---- 8. JSON Options Parser & Entrypoint --------------------------------------------------

fn json_number_or_token(val: &JsonValue) -> Option<f64> {
    match val {
        JsonValue::Number(v, _) => Some(*v),
        JsonValue::String(s) => match s.as_str() {
            "Infinity" => Some(f64::INFINITY),
            "-Infinity" => Some(f64::NEG_INFINITY),
            "NaN" => Some(f64::NAN),
            _ => None,
        },
        JsonValue::Null => Some(f64::NAN),
        _ => None,
    }
}

fn parse_options_json(
    options_json: &str,
) -> Result<(BooleanJobOp, BooleanFullOptions), BooleanFullError> {
    let root = parse_json(options_json).map_err(|msg| {
        FxemJobError::invalid_arg(
            format!("invalid boolean options JSON: {msg}"),
            "{}".to_string(),
            None,
        )
    })?;
    let JsonValue::Object(_) = root else {
        return Err(FxemJobError::invalid_arg(
            "boolean options must be a JSON object",
            "{}".to_string(),
            None,
        ));
    };

    let op_raw = root.get("operation").and_then(JsonValue::as_str);
    let op = match op_raw {
        Some("union") => BooleanJobOp::Union,
        Some("difference") => BooleanJobOp::Difference,
        Some("intersection") => BooleanJobOp::Intersection,
        Some("split") => BooleanJobOp::Split,
        other => {
            return Err(FxemJobError::invalid_arg(
                "operation is 'union', 'difference', 'intersection' or 'split'",
                format!(
                    "{{\"operation\":{}}}",
                    other.map(json_escape).unwrap_or_else(|| "null".to_string())
                ),
                None,
            ));
        }
    };

    let mut opts = BooleanFullOptions::default();

    if let Some(v) = root.get("tolerance") {
        opts.tolerance = json_number_or_token(v).unwrap_or(f64::NAN);
    }
    if let Some(v) = root.get("workBudget").or_else(|| root.get("budget")) {
        if !matches!(v, JsonValue::Null) {
            opts.work_budget = json_number_or_token(v).unwrap_or(DEFAULT_WORK_BUDGET);
        }
    }
    if let Some(v) = root.get("translate") {
        if !matches!(v, JsonValue::Null) {
            match v {
                JsonValue::Array(items) if items.len() == 3 => {
                    let x = json_number_or_token(&items[0]).unwrap_or(f64::NAN);
                    let y = json_number_or_token(&items[1]).unwrap_or(f64::NAN);
                    let z = json_number_or_token(&items[2]).unwrap_or(f64::NAN);
                    opts.translate = Some([x, y, z]);
                }
                _ => {
                    return Err(FxemJobError::invalid_arg(
                        "translate is three finite numbers",
                        format!("{{\"translate\":{}}}", v.to_raw_json()),
                        None,
                    ));
                }
            }
        }
    }
    if let Some(v) = root.get("material") {
        if let Some(s) = v.as_str() {
            opts.material = Some(s.to_string());
        }
    }
    if let Some(v) = root.get("labelId") {
        if let Some(n) = v.as_f64() {
            opts.label_id = n as i32;
        }
    }
    if let Some(v) = root.get("label") {
        if let Some(s) = v.as_str() {
            opts.label = Some(s.to_string());
        }
    }
    if let Some(v) = root.get("tagId") {
        if let Some(n) = v.as_f64() {
            opts.tag_id = n as i32;
        }
    }
    if let Some(v) = root.get("tag") {
        if let Some(s) = v.as_str() {
            opts.tag = Some(s.to_string());
        }
    }
    if let Some(v) = root.get("onPartial") {
        if let Some(s) = v.as_str() {
            opts.on_partial = match s {
                "accept" => BooleanOnPartial::Accept,
                "error" => BooleanOnPartial::Error,
                other => {
                    return Err(FxemJobError::invalid_arg(
                        "onPartial is 'error' or 'accept'",
                        format!("{{\"onPartial\":{}}}", json_escape(other)),
                        None,
                    ));
                }
            };
        }
    }
    if let Some(v) = root.get("slivers") {
        if !matches!(v, JsonValue::Null) {
            opts.slivers = Some(json_number_or_token(v).unwrap_or(f64::NAN));
        }
    }
    if let Some(v) = root.get("details") {
        if !matches!(v, JsonValue::Null) {
            match v.as_str() {
                Some("weld") => opts.details = BooleanDetailsMode::Weld,
                Some("float") => opts.details = BooleanDetailsMode::Float,
                Some("omit") => opts.details = BooleanDetailsMode::Omit,
                Some(other) => opts.invalid_details = Some(other.to_string()),
                None => opts.invalid_details = Some(v.to_raw_json()),
            }
        }
    }
    if let Some(v) = root.get("operandFaces") {
        if !matches!(v, JsonValue::Null) {
            match v {
                JsonValue::Array(items) => {
                    let mut faces = Vec::with_capacity(items.len());
                    for item in items {
                        let Some(n) = item.as_f64() else {
                            return Err(FxemJobError::invalid_arg(
                                "operandFaces must be an array of face indices",
                                "{}".to_string(),
                                None,
                            ));
                        };
                        if !n.is_finite() || n < 0.0 || n > (u32::MAX as f64) {
                            return Err(FxemJobError::invalid_arg(
                                "operandFaces contains out-of-range index",
                                "{}".to_string(),
                                None,
                            ));
                        }
                        faces.push(n as u32);
                    }
                    opts.operand_faces = Some(faces);
                }
                _ => {
                    return Err(FxemJobError::invalid_arg(
                        "operandFaces must be an array of face indices",
                        "{}".to_string(),
                        None,
                    ));
                }
            }
        }
    }

    Ok((op, opts))
}

/// JSON-driven wrapper for `boolean_op_full`, returning serialized `BooleanFullReport` + `names` JSON.
pub fn boolean_op_full_json(
    target: &mut EditMesh,
    operand: Option<&EditMesh>,
    options_json: &str,
) -> Result<String, BooleanFullError> {
    let (op, opts) = parse_options_json(options_json)?;
    let report = boolean_op_full(target, operand, op, &opts)?;
    Ok(report.to_json(target))
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::geom::{is_closed, volume_about};
    use crate::ops::cleanup::{mark_float, mark_part_role};
    use crate::ops::primitives::{append_box, append_cylinder, mark_edge_flags, tag_faces};
    use crate::ops::wave2::flip_faces;

    fn make_box(size: Vec3, center: Vec3) -> EditMesh {
        let mut m = EditMesh::new();
        append_box(
            &mut m,
            size,
            [1, 1, 1],
            center,
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        m
    }

    fn make_box_with_role(size: Vec3, center: Vec3, role: PartRole) -> EditMesh {
        let mut m = make_box(size, center);
        let faces = m.faces();
        mark_part_role(&mut m, &faces, role);
        m
    }

    fn make_hollow(outer: f64, inner: f64) -> EditMesh {
        let mut m = EditMesh::new();
        append_box(
            &mut m,
            [outer, outer, outer],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        let before = m.face_count();
        append_box(
            &mut m,
            [inner, inner, inner],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        let inner_faces: Vec<i32> = m.faces().into_iter().skip(before).collect();
        flip_faces(&mut m, &inner_faces).unwrap();
        m
    }

    fn mesh_vol(m: &EditMesh) -> f64 {
        volume_about(m, [0.0, 0.0, 0.0])
    }

    #[test]
    fn extract_faces_preserves_attributes_corners_and_edge_flags() {
        let mut src = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let lbl = src.name_index_label("plate");
        let role = src.name_index_role("body");
        let mat = src.name_index_material("steel");
        let tag = src.tag_index("top", true);
        let f0 = src.faces()[0];
        src.f_label[f0 as usize] = lbl;
        src.f_role[f0 as usize] = role;
        src.f_material[f0 as usize] = mat;
        src.f_flags[f0 as usize] = FACE_FLOAT;
        src.add_tag(f0, tag);
        for (i, h) in src.face_halves(f0).into_iter().enumerate() {
            src.set_corner(CornerChannelKind::Uv0, h, &[i as f32 * 0.25, 0.5]);
            mark_edge_flags(&mut src, &[h >> 1], EDGE_SHARP, true);
        }

        let extracted = extract_faces_mesh(&src, &[f0 as u32]);
        assert_eq!(extracted.face_count(), 1);
        assert_eq!(extracted.vertex_count(), 4);
        let g = extracted.faces()[0];
        assert_eq!(
            extracted.label_names[extracted.f_label[g as usize] as usize],
            "plate"
        );
        assert_eq!(
            extracted.role_names[extracted.f_role[g as usize] as usize],
            "body"
        );
        assert_eq!(
            extracted.material_names[extracted.f_material[g as usize] as usize],
            "steel"
        );
        assert_eq!(extracted.f_flags[g as usize], FACE_FLOAT);
        assert!(extracted.has_tag(g, extracted.find_tag_index("top")));
        for (i, h) in extracted.face_halves(g).into_iter().enumerate() {
            let uv = extracted.corner(CornerChannelKind::Uv0, h).unwrap();
            assert!((uv[0] - i as f32 * 0.25).abs() < 1e-6);
            assert!((uv[1] - 0.5).abs() < 1e-6);
            assert_ne!(extracted.e_flags[(h >> 1) as usize] & EDGE_SHARP, 0);
        }
    }

    #[test]
    fn difference_drills_through_holes_and_cuts_face_holes_into_ngons() {
        let mut plate = EditMesh::new();
        let plate_lbl = plate.name_index_label("plate");
        let plate_tag = plate.tag_index("plate", true);
        append_box(
            &mut plate,
            [0.4, 0.02, 0.25],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution {
                label: plate_lbl,
                material: 0,
                tag: plate_tag,
            },
        )
        .unwrap();

        let mut drills = EditMesh::new();
        let tool_tag = drills.tag_index("drill-tool", true);
        for i in 0..3 {
            append_cylinder(
                &mut drills,
                0.01,
                0.01,
                0.05,
                16,
                1,
                false,
                [-0.15 + (i as f64) * 0.1, 0.0, 0.06],
                Attribution {
                    label: 0,
                    material: 0,
                    tag: tool_tag,
                },
            )
            .unwrap();
        }

        let opts = BooleanFullOptions {
            label: Some("drill".to_string()),
            tag: Some("holes".to_string()),
            material: Some("bore".to_string()),
            ..Default::default()
        };
        let report =
            boolean_op_full(&mut plate, Some(&drills), BooleanJobOp::Difference, &opts).unwrap();
        assert_eq!(report.status, "ok");
        assert!(is_closed(&plate));
        assert_eq!(report.boundary_edges, 0);
        assert_eq!(report.roles.get("cutB").copied(), Some(48));

        let prism_vol =
            (16.0 / 2.0) * 0.01 * 0.01 * (2.0 * std::f64::consts::PI / 16.0).sin() * 0.02;
        let expected_vol = 0.4 * 0.02 * 0.25 - 3.0 * prism_vol;
        assert!((mesh_vol(&plate) - expected_vol).abs() < 1e-9);

        // Top and bottom split cleanly through the hole row -> 8 plate faces total.
        let p_idx = plate.label_names.iter().position(|s| s == "plate").unwrap() as i32;
        let plate_face_count = plate
            .faces()
            .into_iter()
            .filter(|&f| plate.f_label[f as usize] == p_idx)
            .count();
        assert_eq!(plate_face_count, 8);

        let mat_idx = plate
            .material_names
            .iter()
            .position(|s| s == "bore")
            .unwrap() as i32;
        let bore_count = plate
            .faces()
            .into_iter()
            .filter(|&f| plate.f_material[f as usize] == mat_idx)
            .count();
        assert_eq!(bore_count, 48);
    }

    #[test]
    fn union_intersection_and_split_match_analytic_volumes() {
        let block = make_box([0.1, 0.1, 0.1], [0.2, 0.01, 0.125]);
        let overlap = 0.05 * 0.02 * 0.05;

        let mut u = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
        let ru = boolean_op_full(
            &mut u,
            Some(&block),
            BooleanJobOp::Union,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(ru.status, "ok");
        assert!(is_closed(&u));
        assert!((mesh_vol(&u) - (0.002 + 0.001 - overlap)).abs() < 1e-9);

        let mut inter = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
        let ri = boolean_op_full(
            &mut inter,
            Some(&block),
            BooleanJobOp::Intersection,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(ri.status, "ok");
        assert!(is_closed(&inter));
        assert!((mesh_vol(&inter) - overlap).abs() < 1e-9);

        let mut sp = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
        let opts = BooleanFullOptions {
            label: Some("cut".to_string()),
            ..Default::default()
        };
        let rs = boolean_op_full(&mut sp, Some(&block), BooleanJobOp::Split, &opts).unwrap();
        assert_eq!(rs.status, "ok");
        assert!(is_closed(&sp));
        assert!((mesh_vol(&sp) - 0.002).abs() < 1e-9);
        assert_eq!(rs.roles.get("piece").copied(), Some(6));
    }

    #[test]
    fn handles_freelist_face_holes_on_target_and_operand() {
        // Create meshes with deleted faces (free-list holes where face_high_water != face_count)
        let mut target = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let before_t = target.face_count();
        append_box(
            &mut target,
            [0.2, 0.2, 0.2],
            [1, 1, 1],
            [5.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        for f in target.faces().into_iter().skip(before_t) {
            target.remove_face(f);
        }
        assert!(target.face_high_water as usize > target.face_count());

        let mut operand = make_box([0.5, 0.5, 0.5], [0.25, 0.0, 0.0]);
        let before_o = operand.face_count();
        append_box(
            &mut operand,
            [0.2, 0.2, 0.2],
            [1, 1, 1],
            [-5.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        for f in operand.faces().into_iter().skip(before_o) {
            operand.remove_face(f);
        }
        assert!(operand.face_high_water as usize > operand.face_count());

        let r = boolean_op_full(
            &mut target,
            Some(&operand),
            BooleanJobOp::Difference,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(r.status, "ok");
        assert!(is_closed(&target));
        assert!((mesh_vol(&target) - (1.0 - 0.5 * 0.5 * 0.5)).abs() < 1e-9);
    }

    #[test]
    fn details_omit_float_and_weld_match_part_role_contract() {
        // Omit detail operand
        let mut host = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let bolt = make_box_with_role([0.2, 0.2, 0.2], [0.5, 0.5, 0.0], PartRole::Detail);
        let omit_opts = BooleanFullOptions {
            details: BooleanDetailsMode::Omit,
            ..Default::default()
        };
        let r_omit =
            boolean_op_full(&mut host, Some(&bolt), BooleanJobOp::Union, &omit_opts).unwrap();
        assert_eq!(r_omit.roles.get("omitted").copied(), Some(6));
        assert_eq!(host.face_count(), 6);
        assert!(r_omit
            .diagnostics
            .iter()
            .any(|d| d.message.contains("omits a detail operand")));

        // Float detail operand with material and verify passengers survive later booleans
        let float_opts = BooleanFullOptions {
            details: BooleanDetailsMode::Float,
            label: Some("bolt".to_string()),
            material: Some("steel".to_string()),
            ..Default::default()
        };
        let r_float =
            boolean_op_full(&mut host, Some(&bolt), BooleanJobOp::Union, &float_opts).unwrap();
        assert_eq!(r_float.roles.get("float").copied(), Some(6));
        assert_eq!(host.face_count(), 12);
        assert_eq!(floating_faces(&host).len(), 6);

        // Cut right through the floated bolt: bolt stays untouched!
        let cutter = make_box([0.3, 0.3, 0.3], [0.5, 0.5, 0.0]);
        let r_cut = boolean_op_full(
            &mut host,
            Some(&cutter),
            BooleanJobOp::Difference,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(r_cut.status, "ok");
        assert_eq!(floating_faces(&host).len(), 6);

        // Union with an operand that carries floating faces carries them along too
        let mut arm = make_box([0.5, 0.5, 0.5], [0.0, 1.0, 0.0]);
        let arm_bolt = make_box_with_role([0.1, 0.1, 0.1], [0.0, 1.25, 0.0], PartRole::Detail);
        boolean_op_full(
            &mut arm,
            Some(&arm_bolt),
            BooleanJobOp::Union,
            &BooleanFullOptions {
                details: BooleanDetailsMode::Float,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(floating_faces(&arm).len(), 6);
        boolean_op_full(
            &mut host,
            Some(&arm),
            BooleanJobOp::Union,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(floating_faces(&host).len(), 12);

        // Difference drops operand's floating faces
        let mut diff_tool = make_box([0.2, 0.2, 0.2], [-0.5, 0.0, 0.0]);
        let dt_bolt = make_box_with_role([0.05, 0.05, 0.05], [-0.5, 0.0, 0.2], PartRole::Detail);
        boolean_op_full(
            &mut diff_tool,
            Some(&dt_bolt),
            BooleanJobOp::Union,
            &BooleanFullOptions {
                details: BooleanDetailsMode::Float,
                ..Default::default()
            },
        )
        .unwrap();
        boolean_op_full(
            &mut host,
            Some(&diff_tool),
            BooleanJobOp::Difference,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(floating_faces(&host).len(), 12);

        // Floating-only target fails with model-precondition and markFloat hint
        let mut only_float = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let all_f = only_float.faces();
        mark_float(&mut only_float, &all_f, true);
        let err = boolean_op_full(
            &mut only_float,
            Some(&make_box([0.5, 0.5, 0.5], [0.2, 0.0, 0.0])),
            BooleanJobOp::Union,
            &Default::default(),
        )
        .unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.hint.as_deref().unwrap_or("").contains("markFloat"));
    }

    #[test]
    fn union_with_covered_and_partial_cavities_and_cavity_faults() {
        // Fully covered cavity is dropped during union -> solid cube of volume 1.0
        for size in [0.8, 0.5, 0.999] {
            let mut target = make_box([size, size, size], [0.0, 0.0, 0.0]);
            let tool = make_hollow(1.0, 0.5);
            let r = boolean_op_full(
                &mut target,
                Some(&tool),
                BooleanJobOp::Union,
                &Default::default(),
            )
            .unwrap();
            assert_eq!(r.status, "ok");
            assert!(is_closed(&target));
            assert!((mesh_vol(&target) - 1.0).abs() < 1e-6);
        }

        // Partially covered cavity keeps the uncovered void
        let mut small = make_box([0.3, 0.3, 0.3], [0.0, 0.0, 0.0]);
        let tool = make_hollow(1.0, 0.5);
        let r = boolean_op_full(
            &mut small,
            Some(&tool),
            BooleanJobOp::Union,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(r.status, "ok");
        assert!((mesh_vol(&small) - (0.875 + 0.027)).abs() < 1e-6);

        // Orphan cavity rejected with model-precondition
        let mut bad_tool = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let before = bad_tool.face_count();
        append_box(
            &mut bad_tool,
            [0.5, 0.5, 0.5],
            [1, 1, 1],
            [2.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        let orphan_faces: Vec<i32> = bad_tool.faces().into_iter().skip(before).collect();
        flip_faces(&mut bad_tool, &orphan_faces).unwrap();

        let mut host = make_box([4.0, 1.0, 1.0], [1.0, 0.0, 0.0]);
        let err = boolean_op_full(
            &mut host,
            Some(&bad_tool),
            BooleanJobOp::Difference,
            &Default::default(),
        )
        .unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.detail_json.contains("\"fault\":\"orphan\""));
        // Target untouched on failure
        assert!((mesh_vol(&host) - 4.0).abs() < 1e-9);
    }

    #[test]
    fn face_selector_subset_operand_subtracts_within_single_mesh() {
        let mut m = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
        let before = m.face_count();
        let tool_tag = m.tag_index("tool", true);
        append_cylinder(
            &mut m,
            0.02,
            0.02,
            0.1,
            12,
            1,
            false,
            [0.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: tool_tag,
            },
        )
        .unwrap();
        let tool_faces: Vec<u32> = m
            .faces()
            .into_iter()
            .skip(before)
            .map(|f| f as u32)
            .collect();
        let opts = BooleanFullOptions {
            label: Some("bore".to_string()),
            operand_faces: Some(tool_faces),
            ..Default::default()
        };
        let r = boolean_op_full(&mut m, None, BooleanJobOp::Difference, &opts).unwrap();
        assert_eq!(r.status, "ok");
        assert!(is_closed(&m));
        let prism_vol =
            (12.0 / 2.0) * 0.02 * 0.02 * (2.0 * std::f64::consts::PI / 12.0).sin() * 0.02;
        assert!((mesh_vol(&m) - (0.002 - prism_vol)).abs() < 1e-9);
    }

    #[test]
    fn uv_barycentric_mapping_and_unset_channel_warning() {
        let mut target = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
        for f in target.faces() {
            for h in target.face_halves(f) {
                let p = target.position(target.h_vert[h as usize]);
                target.set_corner(
                    CornerChannelKind::Uv0,
                    h,
                    &[(p[0] * 10.0) as f32, (p[2] * 10.0) as f32],
                );
            }
        }
        let mut tool = EditMesh::new();
        append_cylinder(
            &mut tool,
            0.01,
            0.01,
            0.05,
            16,
            1,
            false,
            [0.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        let r = boolean_op_full(
            &mut target,
            Some(&tool),
            BooleanJobOp::Difference,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(r.status, "ok");
        assert_eq!(r.unset_channels, vec!["uv0".to_string()]);
        assert!(r
            .diagnostics
            .iter()
            .any(|d| d.severity == "warn" && d.message.contains("uv0")));
    }

    #[test]
    fn json_entrypoint_handles_options_and_errors() {
        let mut a = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let b = make_box([0.5, 0.5, 0.5], [0.0, 0.0, 0.0]);
        let json = boolean_op_full_json(
            &mut a,
            Some(&b),
            r#"{"operation":"union","translate":[0.5,0,0],"label":"add","tolerance":1e-5}"#,
        )
        .unwrap();
        assert!(json.contains("\"status\":\"ok\""));
        assert!(json.contains("\"names\":{"));
        assert!(is_closed(&a));
        // Volume = 1.0 + 0.125 - (0.25 * 0.5 * 0.5) = 1.0625
        assert!((mesh_vol(&a) - 1.0625).abs() < 1e-6);

        // Invalid details mode rejected cleanly
        let mut c = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let err = boolean_op_full_json(
            &mut c,
            Some(&b),
            r#"{"operation":"union","details":"FLOAT","tolerance":1e-5}"#,
        )
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert_eq!(err.message, "details is 'weld', 'float' or 'omit'");
        let _ = tag_faces;
    }

    #[test]
    fn pinched_hole_region_splits_into_clean_strips() {
        let mut m = make_box([1.0, 0.2, 1.0], [0.0, 0.0, 0.0]);
        let mut tool = make_box([0.2, 0.4, 0.2], [-0.2, 0.1, 0.0]);
        append_cylinder(
            &mut tool,
            0.2,
            0.2,
            0.4,
            4,
            1,
            false,
            [0.3, 0.1, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        let before = mesh_vol(&m);
        let r = boolean_op_full(
            &mut m,
            Some(&tool),
            BooleanJobOp::Difference,
            &BooleanFullOptions {
                label: Some("cut".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(r.status, "ok");
        assert!(is_closed(&m));
        assert!((before - mesh_vol(&m) - (0.2 * 0.2 * 0.2 + 2.0 * 0.2 * 0.2 * 0.2)).abs() < 1e-9);
    }

    #[test]
    fn details_edge_cases_and_all_floating_operand_union() {
        // Difference treats details: 'float' as weld (cuts normally)
        let mut cut = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let detail_cutter = make_box_with_role([0.3, 0.3, 0.3], [0.5, 0.0, 0.0], PartRole::Detail);
        let r = boolean_op_full(
            &mut cut,
            Some(&detail_cutter),
            BooleanJobOp::Difference,
            &BooleanFullOptions {
                details: BooleanDetailsMode::Float,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(r.status, "ok");
        assert!(floating_faces(&cut).is_empty());
        assert!((mesh_vol(&cut) - (1.0 - 0.15 * 0.3 * 0.3)).abs() < 1e-9);

        // Detail-on-detail union welds even with details: 'float'
        let mut grip = make_box_with_role([0.4, 0.4, 0.4], [0.0, 0.0, 0.0], PartRole::Detail);
        let knob = make_box_with_role([0.2, 0.2, 0.2], [0.2, 0.2, 0.0], PartRole::Detail);
        let rg = boolean_op_full(
            &mut grip,
            Some(&knob),
            BooleanJobOp::Union,
            &BooleanFullOptions {
                details: BooleanDetailsMode::Float,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(rg.status, "ok");
        assert!(floating_faces(&grip).is_empty());

        // details != weld rejected on intersection and on FaceSelector operand
        let mut a = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let e1 = boolean_op_full(
            &mut a,
            Some(&detail_cutter),
            BooleanJobOp::Intersection,
            &BooleanFullOptions {
                details: BooleanDetailsMode::Omit,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(e1.code, "model-invalid-argument");

        let e2 = boolean_op_full(
            &mut a,
            None,
            BooleanJobOp::Union,
            &BooleanFullOptions {
                details: BooleanDetailsMode::Float,
                operand_faces: Some(vec![0, 1, 2]),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(e2.code, "model-invalid-argument");
        assert!(e2.hint.as_deref().unwrap_or("").contains("markRole"));

        // All-floating operand rides along untouched on union, fails on difference
        let mut all_float_op = make_box([0.2, 0.2, 0.2], [2.0, 0.0, 0.0]);
        let f_all = all_float_op.faces();
        mark_float(&mut all_float_op, &f_all, true);
        let mut host = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let r_ride = boolean_op_full(
            &mut host,
            Some(&all_float_op),
            BooleanJobOp::Union,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(r_ride.roles.get("float").copied(), Some(6));
        assert_eq!(floating_faces(&host).len(), 6);

        let e_diff = boolean_op_full(
            &mut host,
            Some(&all_float_op),
            BooleanJobOp::Difference,
            &Default::default(),
        )
        .unwrap_err();
        assert_eq!(e_diff.code, "model-precondition");
        assert!(e_diff.detail_json.contains("\"operand\":\"operand\""));
    }

    #[test]
    fn error_contracts_degenerate_no_effect_partial_budget_and_overlap() {
        // 1. Degenerate: operand covers entire target on difference & split
        let mut t1 = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let big = make_box([2.0, 2.0, 2.0], [0.0, 0.0, 0.0]);
        assert_eq!(
            boolean_op_full(
                &mut t1,
                Some(&big),
                BooleanJobOp::Difference,
                &Default::default()
            )
            .unwrap_err()
            .code,
            "model-degenerate"
        );
        assert_eq!(
            boolean_op_full(
                &mut t1,
                Some(&big),
                BooleanJobOp::Split,
                &Default::default()
            )
            .unwrap_err()
            .code,
            "model-degenerate"
        );

        // 2. No-effect: disjoint operand on difference, intersection, split
        let far = make_box([0.2, 0.2, 0.2], [5.0, 0.0, 0.0]);
        for op in [
            BooleanJobOp::Difference,
            BooleanJobOp::Intersection,
            BooleanJobOp::Split,
        ] {
            let err = boolean_op_full(&mut t1, Some(&far), op, &Default::default()).unwrap_err();
            assert_eq!(err.code, "model-op-no-effect");
        }

        // 3. Partial non-manifold (edge-touching boxes) rejected even under onPartial: Accept
        let mut edge_a = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let edge_b = make_box([1.0, 1.0, 1.0], [1.0, 1.0, 0.0]);
        let err_partial = boolean_op_full(
            &mut edge_a,
            Some(&edge_b),
            BooleanJobOp::Union,
            &BooleanFullOptions {
                on_partial: BooleanOnPartial::Accept,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(err_partial.code, "model-partial");
        assert!(err_partial.detail_json.contains("open-edge"));
        assert_eq!(edge_a.face_count(), 6);

        // 4. Work budget exceeded
        let mut plate = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
        let mut drills = EditMesh::new();
        for i in 0..2 {
            append_cylinder(
                &mut drills,
                0.01,
                0.01,
                0.05,
                16,
                1,
                false,
                [-0.1 + (i as f64) * 0.2, 0.0, 0.0],
                Attribution {
                    label: 0,
                    material: 0,
                    tag: -1,
                },
            )
            .unwrap();
        }
        let err_budget = boolean_op_full(
            &mut plate,
            Some(&drills),
            BooleanJobOp::Difference,
            &BooleanFullOptions {
                work_budget: 50.0,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(err_budget.code, "model-work-budget");
        assert!(err_budget.hint.as_deref().unwrap_or("").contains("native"));

        // 5. Overlapping target components rejected
        let mut overlap_target = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        append_box(
            &mut overlap_target,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.5, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        let err_ov = boolean_op_full(
            &mut overlap_target,
            Some(&make_box([0.2, 0.2, 2.0], [0.25, 0.0, 0.0])),
            BooleanJobOp::Difference,
            &Default::default(),
        )
        .unwrap_err();
        assert_eq!(err_ov.code, "model-precondition");
        assert!(err_ov.message.contains("target components do not overlap"));

        // 6. Invalid translate and negative slivers rejected
        assert_eq!(
            boolean_op_full(
                &mut t1,
                Some(&far),
                BooleanJobOp::Union,
                &BooleanFullOptions {
                    translate: Some([f64::NAN, 0.0, 0.0]),
                    ..Default::default()
                },
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            boolean_op_full(
                &mut t1,
                Some(&far),
                BooleanJobOp::Union,
                &BooleanFullOptions {
                    slivers: Some(-0.01),
                    ..Default::default()
                },
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
    }

    #[test]
    fn sharp_cut_curve_and_target_edge_intent_preserved() {
        let mut plate = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
        let all_edges = plate.edges();
        mark_edge_flags(&mut plate, &all_edges, EDGE_SHARP, true);
        let mut drill = EditMesh::new();
        append_cylinder(
            &mut drill,
            0.01,
            0.01,
            0.05,
            16,
            1,
            false,
            [0.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
        let r = boolean_op_full(
            &mut plate,
            Some(&drill),
            BooleanJobOp::Difference,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(r.status, "ok");
        let sharp_count = plate
            .edges()
            .into_iter()
            .filter(|&e| (plate.e_flags[e as usize] & EDGE_SHARP) != 0)
            .count();
        // 12 box edges + 4 splits where hole cut lines meet outer rim + 2 * 16 hole rims = 48
        assert_eq!(sharp_count, 12 + 4 + 32);
    }
}
