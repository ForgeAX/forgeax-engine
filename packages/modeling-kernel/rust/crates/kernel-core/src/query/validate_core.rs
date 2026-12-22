//! Core `EditMesh` validation engine with exact semantic parity to
//! `packages/modeling/src/validate.ts` (`validateMesh`).

use std::collections::{HashMap, HashSet};

use crate::dmath::{atan2, hypot3};
use crate::mesh::geom::{
    cross, dot, face_centroid, face_normal, faces_volume_about, length, newell, normalize, sub,
    Vec3,
};
use crate::mesh::triangulate::triangulate_loop;
use crate::mesh::{CornerChannel, CornerChannelKind, EditMesh, NONE};
use crate::ops::intersect::{edge_components, face_contacts, Contact, EdgeComponents, FaceContact};
use crate::ops::region::{region_groups, RegionMode};
use crate::ops::remesh_query::orient2d;

use super::quality_report::{
    fmt_f64, json_escape, mesh_quality_report, parse_json, JsonValue, ResolvedQualityLimits,
};
use super::tri_bvh::TriangleBvh;

const DEFAULT_TOLERANCE: f64 = 1e-5;
const DEFAULT_MAX_CONTACT_PAIRS: usize = 32;
const COVERAGE_SAMPLE_LIMIT: usize = 8;
const UV_COLLAPSE: f64 = 1e-3;
const IN_PLANE: f64 = 1e-12;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Severity {
    Error,
    Warn,
    Info,
}

impl Severity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warn => "warn",
            Self::Info => "info",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ValidationIssue {
    pub code: &'static str,
    pub severity: Severity,
    pub detail_json: String,
}

impl ValidationIssue {
    fn new(code: &'static str, severity: Severity, detail_json: String) -> Self {
        Self {
            code,
            severity,
            detail_json,
        }
    }

    fn to_json(&self) -> String {
        format!(
            "{{\"code\":{},\"severity\":{},\"detail\":{}}}",
            json_escape(self.code),
            json_escape(self.severity.as_str()),
            self.detail_json,
        )
    }
}

#[derive(Debug, Clone)]
pub struct CheckedCoverage {
    pub code: &'static str,
    pub subjects: usize,
}

#[derive(Debug, Clone)]
pub struct UncheckedCoverage {
    pub code: &'static str,
    pub reason: &'static str,
    pub subjects: usize,
    pub sample: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ValidationCoverage {
    pub checked: Vec<CheckedCoverage>,
    pub unchecked: Vec<UncheckedCoverage>,
}

impl ValidationCoverage {
    fn to_json(&self) -> String {
        let checked: Vec<String> = self
            .checked
            .iter()
            .map(|c| {
                format!(
                    "{{\"code\":{},\"subjects\":{}}}",
                    json_escape(c.code),
                    c.subjects
                )
            })
            .collect();
        let unchecked: Vec<String> = self
            .unchecked
            .iter()
            .map(|u| {
                let sample: Vec<String> = u.sample.iter().map(|s| json_escape(s)).collect();
                format!(
                    "{{\"code\":{},\"reason\":{},\"subjects\":{},\"sample\":[{}]}}",
                    json_escape(u.code),
                    json_escape(u.reason),
                    u.subjects,
                    sample.join(","),
                )
            })
            .collect();
        format!(
            "{{\"checked\":[{}],\"unchecked\":[{}]}}",
            checked.join(","),
            unchecked.join(","),
        )
    }
}

struct LedgerEntry {
    code: &'static str,
    subjects: Vec<String>,
    evaluated: HashSet<String>,
    skipped: HashMap<String, &'static str>,
}

struct CoverageLedger {
    entries: Vec<LedgerEntry>,
    index: HashMap<&'static str, usize>,
}

impl CoverageLedger {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            index: HashMap::new(),
        }
    }

    fn ensure_entry(&mut self, code: &'static str) -> usize {
        if let Some(&idx) = self.index.get(code) {
            return idx;
        }
        let idx = self.entries.len();
        self.entries.push(LedgerEntry {
            code,
            subjects: Vec::new(),
            evaluated: HashSet::new(),
            skipped: HashMap::new(),
        });
        self.index.insert(code, idx);
        idx
    }

    fn set_subjects(&mut self, code: &'static str, subjects: &[String]) -> usize {
        let idx = self.ensure_entry(code);
        let mut unique = Vec::with_capacity(subjects.len());
        let mut seen = HashSet::with_capacity(subjects.len());
        for s in subjects {
            if seen.insert(s.as_str()) {
                unique.push(s.clone());
            }
        }
        self.entries[idx].subjects = unique;
        idx
    }

    fn run_all(&mut self, code: &'static str, subjects: &[String]) {
        let idx = self.set_subjects(code, subjects);
        let all: HashSet<String> = self.entries[idx].subjects.iter().cloned().collect();
        self.entries[idx].evaluated = all;
    }

    fn run_subset(&mut self, code: &'static str, subjects: &[String], done: &HashSet<String>) {
        let idx = self.set_subjects(code, subjects);
        self.entries[idx].evaluated = done.clone();
    }

    fn run_mesh(&mut self, code: &'static str) {
        self.run_all(code, &["mesh".to_string()]);
    }

    fn off(&mut self, code: &'static str, reason: &'static str) {
        let idx = self.set_subjects(code, &["mesh".to_string()]);
        self.entries[idx].evaluated.clear();
        self.entries[idx].skipped.insert("mesh".to_string(), reason);
    }

    fn mark_evaluated(&mut self, code: &'static str, subject: &str) {
        let idx = self.ensure_entry(code);
        self.entries[idx].evaluated.insert(subject.to_string());
    }

    fn skip(&mut self, code: &'static str, subject: &str, reason: &'static str) {
        let idx = self.ensure_entry(code);
        self.entries[idx]
            .skipped
            .insert(subject.to_string(), reason);
    }

    fn build(&self) -> ValidationCoverage {
        let mut checked = Vec::new();
        let mut unchecked = Vec::new();
        for entry in &self.entries {
            if entry.subjects.is_empty() {
                continue;
            }
            let mut count = 0usize;
            let mut left_idx: HashMap<&'static str, usize> = HashMap::new();
            for subject in &entry.subjects {
                if entry.evaluated.contains(subject) {
                    count += 1;
                    continue;
                }
                let reason = entry.skipped.get(subject).copied().unwrap_or("unsupported");
                let u_idx = match left_idx.get(reason) {
                    Some(&i) => i,
                    None => {
                        let i = unchecked.len();
                        unchecked.push(UncheckedCoverage {
                            code: entry.code,
                            reason,
                            subjects: 0,
                            sample: Vec::new(),
                        });
                        left_idx.insert(reason, i);
                        i
                    }
                };
                let bucket = &mut unchecked[u_idx];
                bucket.subjects += 1;
                if bucket.sample.len() < COVERAGE_SAMPLE_LIMIT {
                    bucket.sample.push(subject.clone());
                }
            }
            if count > 0 {
                checked.push(CheckedCoverage {
                    code: entry.code,
                    subjects: count,
                });
            }
        }
        ValidationCoverage { checked, unchecked }
    }
}

// ---- Options parsing ----------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ShellsOption {
    expected: Option<usize>,
}

#[derive(Debug, Clone)]
struct SliversOption {
    width: f64,
    width_valid: bool,
    width_raw_json: String,
    part: Option<String>,
}

#[derive(Debug, Clone)]
struct QualityGateOption {
    part: String,
    limits: Option<JsonValue>,
}

#[derive(Debug, Clone)]
struct CoreValidateOptions {
    tolerance: f64,
    shells: Option<ShellsOption>,
    min_thickness: Option<f64>,
    slivers: Option<SliversOption>,
    unique_uv: bool,
    quality: Option<Vec<QualityGateOption>>,
    touches: bool,
    skip_t_junction_issue: bool,
    excused_part_pairs: Vec<(String, String)>,
    max_contact_pairs: usize,
    max_findings: Option<usize>,
}

impl Default for CoreValidateOptions {
    fn default() -> Self {
        Self {
            tolerance: DEFAULT_TOLERANCE,
            shells: None,
            min_thickness: None,
            slivers: None,
            unique_uv: false,
            quality: None,
            touches: true,
            skip_t_junction_issue: false,
            excused_part_pairs: Vec::new(),
            max_contact_pairs: DEFAULT_MAX_CONTACT_PAIRS,
            max_findings: None,
        }
    }
}

fn parse_shells_option(val: &JsonValue) -> Result<Option<ShellsOption>, String> {
    match val {
        JsonValue::Null | JsonValue::Bool(false) => Ok(None),
        JsonValue::Bool(true) => Ok(Some(ShellsOption { expected: None })),
        JsonValue::Object(_) => {
            let expected = match val.get("expected") {
                None | Some(JsonValue::Null) => None,
                Some(JsonValue::Number(v, _)) if v.is_finite() && *v >= 0.0 => Some(*v as usize),
                Some(_) => return Err("shells.expected must be a non-negative number".to_string()),
            };
            Ok(Some(ShellsOption { expected }))
        }
        _ => Err("shells must be an object or boolean".to_string()),
    }
}

fn parse_slivers_option(val: &JsonValue) -> Result<Option<SliversOption>, String> {
    match val {
        JsonValue::Null | JsonValue::Bool(false) => Ok(None),
        JsonValue::Object(_) => {
            let (width, width_valid, width_raw_json) = match val.get("width") {
                Some(JsonValue::Number(v, raw)) => (*v, v.is_finite() && *v > 0.0, raw.clone()),
                Some(other) => (f64::NAN, false, other.to_raw_json()),
                None => (f64::NAN, false, "null".to_string()),
            };
            let part = match val.get("part") {
                None | Some(JsonValue::Null) => None,
                Some(JsonValue::String(s)) => Some(s.clone()),
                Some(_) => return Err("slivers.part must be a string".to_string()),
            };
            Ok(Some(SliversOption {
                width,
                width_valid,
                width_raw_json,
                part,
            }))
        }
        _ => Err("slivers must be an object".to_string()),
    }
}

fn parse_quality_gates(val: &JsonValue) -> Result<Option<Vec<QualityGateOption>>, String> {
    match val {
        JsonValue::Null => Ok(None),
        JsonValue::Array(items) => {
            let mut gates = Vec::with_capacity(items.len());
            for item in items {
                let Some(part) = item.get("part").and_then(JsonValue::as_str) else {
                    return Err("each quality gate must specify a string 'part'".to_string());
                };
                let limits = item.get("limits").cloned();
                gates.push(QualityGateOption {
                    part: part.to_string(),
                    limits,
                });
            }
            Ok(Some(gates))
        }
        _ => Err("quality must be an array".to_string()),
    }
}

fn parse_excused_pairs(val: &JsonValue) -> Result<Vec<(String, String)>, String> {
    let JsonValue::Array(items) = val else {
        return Err("excusedPartPairs must be an array of [string, string]".to_string());
    };
    let mut out = Vec::with_capacity(items.len());
    for pair in items {
        let JsonValue::Array(elems) = pair else {
            return Err("each excusedPartPairs entry must be a 2-element array".to_string());
        };
        if elems.len() != 2 {
            return Err("each excusedPartPairs entry must have 2 part names".to_string());
        }
        let (Some(a), Some(b)) = (elems[0].as_str(), elems[1].as_str()) else {
            return Err("excusedPartPairs entries must be strings".to_string());
        };
        out.push((a.to_string(), b.to_string()));
    }
    Ok(out)
}

fn parse_options_json(options_json: &str) -> Result<CoreValidateOptions, String> {
    let trimmed = options_json.trim();
    if trimmed.is_empty() {
        return Ok(CoreValidateOptions::default());
    }
    let root = parse_json(trimmed)?;
    if matches!(root, JsonValue::Null) {
        return Ok(CoreValidateOptions::default());
    }
    if !matches!(root, JsonValue::Object(_)) {
        return Err("validate options must be a JSON object".to_string());
    }
    let mut opts = CoreValidateOptions::default();
    if let Some(v) = root.get("tolerance") {
        if !matches!(v, JsonValue::Null) {
            let tol = v
                .as_f64()
                .ok_or_else(|| "tolerance must be a number".to_string())?;
            if !(tol.is_finite() && tol >= 0.0) {
                return Err("tolerance must be a finite number >= 0".to_string());
            }
            opts.tolerance = tol;
        }
    }
    if let Some(v) = root.get("shells") {
        opts.shells = parse_shells_option(v)?;
    }
    if let Some(v) = root.get("minThickness") {
        if !matches!(v, JsonValue::Null) {
            let t = v
                .as_f64()
                .ok_or_else(|| "minThickness must be a number".to_string())?;
            opts.min_thickness = Some(t);
        }
    }
    if let Some(v) = root.get("slivers") {
        opts.slivers = parse_slivers_option(v)?;
    }
    if let Some(v) = root.get("uniqueUv") {
        if let Some(b) = v.as_bool() {
            opts.unique_uv = b;
        }
    }
    if let Some(v) = root.get("quality") {
        opts.quality = parse_quality_gates(v)?;
    }
    if let Some(v) = root.get("touches") {
        if let Some(b) = v.as_bool() {
            opts.touches = b;
        }
    }
    if let Some(v) = root.get("skipTJunctionIssue") {
        if let Some(b) = v.as_bool() {
            opts.skip_t_junction_issue = b;
        }
    } else if let Some(v) = root.get("watertight") {
        if !matches!(v, JsonValue::Null | JsonValue::Bool(false)) {
            opts.skip_t_junction_issue = true;
        }
    }
    if let Some(v) = root.get("excusedPartPairs") {
        if !matches!(v, JsonValue::Null) {
            opts.excused_part_pairs = parse_excused_pairs(v)?;
        }
    }
    if let Some(v) = root.get("maxContactPairs") {
        if let Some(n) = v.as_f64() {
            if n.is_finite() && n >= 0.0 {
                opts.max_contact_pairs = n as usize;
            }
        }
    }
    if let Some(v) = root.get("maxFindings") {
        if !matches!(v, JsonValue::Null) {
            let n = v
                .as_f64()
                .ok_or_else(|| "maxFindings must be a number".to_string())?;
            if !(n.is_finite() && n >= 0.0) {
                return Err("maxFindings must be a finite non-negative number".to_string());
            }
            opts.max_findings = Some(n as usize);
        }
    }
    Ok(opts)
}

// ---- Safe topology & geometry helpers -----------------------------------------------------

fn safe_position(mesh: &EditMesh, v: i32) -> Option<Vec3> {
    if v >= 0 && ((v as usize) * 3 + 2) < mesh.pos.len() {
        Some(mesh.position(v))
    } else {
        None
    }
}

fn safe_face_halves(mesh: &EditMesh, f: i32) -> Vec<i32> {
    if f < 0 || (f as usize) >= mesh.f_half.len() {
        return Vec::new();
    }
    let start = mesh.f_half[f as usize];
    if start < 0 || start >= mesh.half_high_water {
        return Vec::new();
    }
    let limit = (mesh.half_high_water.max(1) as usize).min(mesh.h_next.len());
    let mut out = Vec::with_capacity(mesh.f_len[f as usize].max(0) as usize);
    let mut visited = HashSet::new();
    let mut h = start;
    while out.len() < limit {
        if h < 0 || h >= mesh.half_high_water || !visited.insert(h) {
            break;
        }
        out.push(h);
        h = mesh.h_next[h as usize];
        if h == start || h == NONE {
            break;
        }
    }
    out
}

fn faces_volume(mesh: &EditMesh, faces: &[i32]) -> f64 {
    let Some(&first_f) = faces.first() else {
        return 0.0;
    };
    let start_h = mesh.f_half[first_f as usize];
    if start_h < 0 || start_h >= mesh.half_high_water {
        return 0.0;
    }
    let Some(pivot) = safe_position(mesh, mesh.h_vert[start_h as usize]) else {
        return 0.0;
    };
    faces_volume_about(mesh, faces.iter().copied(), pivot)
}

/// Exact generalized winding number matching `packages/modeling/src/geom.ts::windingNumber`.
fn winding_number_exact(mesh: &EditMesh, faces: &[i32], p: Vec3) -> f64 {
    let [px, py, pz] = p;
    let mut total = 0.0_f64;
    for &face in faces {
        let halves = safe_face_halves(mesh, face);
        if halves.len() < 3 {
            continue;
        }
        let Some(p0) = safe_position(mesh, mesh.h_vert[halves[0] as usize]) else {
            continue;
        };
        let (ax, ay, az) = (p0[0] - px, p0[1] - py, p0[2] - pz);
        let la = hypot3(ax, ay, az);
        let Some(p1) = safe_position(mesh, mesh.h_vert[halves[1] as usize]) else {
            continue;
        };
        let (mut bx, mut by, mut bz) = (p1[0] - px, p1[1] - py, p1[2] - pz);
        let mut lb = hypot3(bx, by, bz);
        for &h in &halves[2..] {
            let Some(pc) = safe_position(mesh, mesh.h_vert[h as usize]) else {
                continue;
            };
            let (cx, cy, cz) = (pc[0] - px, pc[1] - py, pc[2] - pz);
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
        }
    }
    total / (4.0 * std::f64::consts::PI)
}

fn part_faces(mesh: &EditMesh, faces: &[i32], name: &str) -> Vec<i32> {
    let tag = mesh.find_tag_index(name);
    if tag >= 0 {
        return faces
            .iter()
            .copied()
            .filter(|&f| mesh.has_tag(f, tag))
            .collect();
    }
    let label = mesh
        .label_names
        .iter()
        .position(|l| l == name)
        .map(|i| i as i32)
        .unwrap_or(-1);
    if label > 0 {
        faces
            .iter()
            .copied()
            .filter(|&f| mesh.f_label[f as usize] == label)
            .collect()
    } else {
        Vec::new()
    }
}

fn loop_width(points: &[Vec3]) -> f64 {
    if points.is_empty() {
        return 0.0;
    }
    let mut longest = -1.0_f64;
    let mut from = 0usize;
    let n = points.len();
    for i in 0..n {
        let d = sub(points[(i + 1) % n], points[i]);
        let l = dot(d, d);
        if l > longest {
            longest = l;
            from = i;
        }
    }
    let a = points[from];
    let d = sub(points[(from + 1) % n], a);
    let len2 = dot(d, d);
    let mut width = 0.0_f64;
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

// ---- UV0 validation -----------------------------------------------------------------------

struct UvTriangleSample {
    face: i32,
    uv: f64,
    doubled: f64,
}

#[derive(Default)]
struct UvValidation {
    missing: usize,
    area_uv: f64,
    area_3d: f64,
    triangles: Vec<UvTriangleSample>,
}

impl UvValidation {
    fn face(
        &mut self,
        channel: &CornerChannel,
        tolerance: f64,
        face: i32,
        halves: &[i32],
        points: &[Vec3],
        tris: Option<&[usize]>,
    ) {
        if halves
            .iter()
            .any(|&h| h < 0 || (h as usize) >= channel.set.len() || channel.set[h as usize] == 0)
        {
            self.missing += 1;
            return;
        }
        let Some(tris) = tris else {
            return;
        };
        for chunk in tris.chunks_exact(3) {
            let (a, b, c) = (chunk[0], chunk[1], chunk[2]);
            let u = (halves[a] as usize) * 2;
            let v = (halves[b] as usize) * 2;
            let w = (halves[c] as usize) * 2;
            let x = channel.values[u] as f64;
            let y = channel.values[u + 1] as f64;
            let uv = ((channel.values[v] as f64) - x) * ((channel.values[w + 1] as f64) - y)
                - ((channel.values[v + 1] as f64) - y) * ((channel.values[w] as f64) - x);
            let (p, q, r) = (points[a], points[b], points[c]);
            let pq = sub(q, p);
            let pr = sub(r, p);
            let doubled = length(cross(pq, pr));
            self.area_uv += uv.abs();
            self.area_3d += doubled;
            let t = tolerance;
            if doubled * 0.5 <= t * t || length(pq) < t || length(sub(r, q)) < t || length(pr) < t {
                continue;
            }
            self.triangles.push(UvTriangleSample { face, uv, doubled });
        }
    }

    fn finish(&mut self, max_pairs: usize) -> Vec<ValidationIssue> {
        let mut issues = Vec::new();
        let scale = if self.area_3d > 0.0 {
            self.area_uv / self.area_3d
        } else {
            0.0
        };
        let mut faces = Vec::new();
        let mut count = 0usize;
        let mut previous: Option<i32> = None;
        for tri in &self.triangles {
            if tri.uv.abs() > UV_COLLAPSE * scale * tri.doubled || previous == Some(tri.face) {
                continue;
            }
            previous = Some(tri.face);
            count += 1;
            if faces.len() < max_pairs {
                faces.push(tri.face);
            }
        }
        self.triangles.clear();
        if self.missing > 0 {
            issues.push(ValidationIssue::new(
                "uv-missing",
                Severity::Info,
                format!("{{\"faces\":{}}}", self.missing),
            ));
        }
        if count > 0 {
            issues.push(ValidationIssue::new(
                "uv-degenerate",
                Severity::Warn,
                format!("{{\"count\":{count},\"faces\":{}}}", fmt_i32_list(&faces)),
            ));
        }
        issues
    }
}

// ---- Individual validation checks ---------------------------------------------------------

struct FaceScanResult {
    face_names: Vec<String>,
    planar: HashSet<String>,
    triangles: usize,
    quads: usize,
    ngons: usize,
    uv_issues: Option<Vec<ValidationIssue>>,
    fatal_oob: bool,
}

fn scan_faces(
    mesh: &EditMesh,
    faces: &[i32],
    tolerance: f64,
    max_pairs: usize,
    issues: &mut Vec<ValidationIssue>,
) -> FaceScanResult {
    let channel = mesh.channels[CornerChannelKind::Uv0 as usize].as_ref();
    let mut uv = UvValidation::default();
    let mut face_names = Vec::with_capacity(faces.len());
    let mut planar = HashSet::with_capacity(faces.len());
    let mut triangles = 0usize;
    let mut quads = 0usize;
    let mut ngons = 0usize;
    let mut fatal_oob = false;

    for &f in faces {
        let f_name = f.to_string();
        face_names.push(f_name.clone());
        let halves = safe_face_halves(mesh, f);
        let expected_len = mesh.f_len[f as usize];
        if halves.len() as i32 != expected_len {
            issues.push(ValidationIssue::new(
                "topology-loop",
                Severity::Error,
                format!(
                    "{{\"face\":{f},\"expected\":{expected_len},\"actual\":{}}}",
                    halves.len()
                ),
            ));
        }
        match expected_len {
            3 => triangles += 1,
            4 => quads += 1,
            n if n > 4 => ngons += 1,
            _ => {}
        }
        for &h in &halves {
            let next = mesh.h_next[h as usize];
            let next_ok = next >= 0 && next < mesh.half_high_water;
            if mesh.h_face[h as usize] != f || !next_ok || mesh.h_prev[next as usize] != h {
                issues.push(ValidationIssue::new(
                    "topology-loop",
                    Severity::Error,
                    format!("{{\"face\":{f},\"half\":{h}}}"),
                ));
            }
            let v = mesh.h_vert[h as usize];
            if !mesh.is_vertex_alive(v) {
                issues.push(ValidationIssue::new(
                    "topology-dead-reference",
                    Severity::Error,
                    format!("{{\"face\":{f},\"vertex\":{v}}}"),
                ));
            }
            let twin = h ^ 1;
            let twin_ok = twin >= 0 && twin < mesh.half_high_water;
            if !twin_ok || !next_ok {
                fatal_oob = true;
                issues.push(ValidationIssue::new(
                    "topology-twin",
                    Severity::Error,
                    format!("{{\"half\":{h}}}"),
                ));
            } else if mesh.h_vert[twin as usize] != mesh.h_vert[next as usize] {
                issues.push(ValidationIssue::new(
                    "topology-twin",
                    Severity::Error,
                    format!("{{\"half\":{h}}}"),
                ));
            }
        }
        let mut points = Vec::with_capacity(halves.len());
        for &h in &halves {
            match safe_position(mesh, mesh.h_vert[h as usize]) {
                Some(p) => points.push(p),
                None => {
                    fatal_oob = true;
                    points.push([0.0, 0.0, 0.0]);
                }
            }
        }
        let vector = newell(&points);
        let area = length(vector) * 0.5;
        let degenerate = area <= tolerance * tolerance;
        let tris = if degenerate && channel.is_none() {
            None
        } else {
            triangulate_loop(&points)
        };
        if let Some(ch) = channel {
            uv.face(ch, tolerance, f, &halves, &points, tris.as_deref());
        }
        if degenerate {
            issues.push(ValidationIssue::new(
                "face-degenerate",
                Severity::Error,
                format!("{{\"face\":{f},\"area\":{}}}", fmt_f64(area)),
            ));
            continue;
        }
        planar.insert(f_name);
        let n = normalize(vector);
        let origin = points[0];
        let mut deviation = f64::NEG_INFINITY;
        for &point in &points {
            let d = dot(sub(point, origin), n).abs();
            if d > deviation {
                deviation = d;
            }
        }
        if deviation > tolerance * 10.0 {
            issues.push(ValidationIssue::new(
                "face-nonplanar",
                Severity::Warn,
                format!("{{\"face\":{f},\"deviation\":{}}}", fmt_f64(deviation)),
            ));
        }
        if tris.is_none() {
            issues.push(ValidationIssue::new(
                "face-degenerate",
                Severity::Error,
                format!("{{\"face\":{f},\"reason\":\"self-overlapping\"}}"),
            ));
        }
    }

    let uv_issues = channel.map(|_| uv.finish(max_pairs));
    FaceScanResult {
        face_names,
        planar,
        triangles,
        quads,
        ngons,
        uv_issues,
        fatal_oob,
    }
}

struct BoundaryScanResult {
    boundary_edges: usize,
    non_manifold_edges: usize,
    dead: Vec<i32>,
}

fn boundary_scan(mesh: &EditMesh) -> BoundaryScanResult {
    let mut boundary_edges = 0usize;
    let mut dead = Vec::new();
    let mut edge_pairs: HashMap<(i32, i32), usize> = HashMap::new();
    for e in mesh.edges() {
        let a = mesh.h_face[(e * 2) as usize];
        let b = mesh.h_face[(e * 2 + 1) as usize];
        if a == NONE && b == NONE {
            dead.push(e);
        } else if a == NONE || b == NONE {
            boundary_edges += 1;
        }
        let va = mesh.h_vert[(e * 2) as usize];
        let vb = mesh.h_vert[(e * 2 + 1) as usize];
        let key = if va < vb { (va, vb) } else { (vb, va) };
        *edge_pairs.entry(key).or_insert(0) += 1;
    }
    let non_manifold_edges = edge_pairs.values().filter(|&&c| c > 1).count();
    BoundaryScanResult {
        boundary_edges,
        non_manifold_edges,
        dead,
    }
}

#[inline]
fn norm_bits(x: f64) -> u64 {
    if x == 0.0 {
        0.0_f64.to_bits()
    } else {
        x.to_bits()
    }
}

#[inline]
fn pos_key(mesh: &EditMesh, v: i32) -> [u64; 3] {
    let p = safe_position(mesh, v).unwrap_or([0.0; 3]);
    [norm_bits(p[0]), norm_bits(p[1]), norm_bits(p[2])]
}

fn face_shape_key(mesh: &EditMesh, f: i32) -> Vec<[u64; 3]> {
    let mut keys: Vec<[u64; 3]> = safe_face_halves(mesh, f)
        .into_iter()
        .map(|h| pos_key(mesh, mesh.h_vert[h as usize]))
        .collect();
    keys.sort_unstable();
    keys
}

fn check_orientation(
    mesh: &EditMesh,
    faces: &[i32],
    max_pairs: usize,
    issues: &mut Vec<ValidationIssue>,
) {
    let comps = region_groups(mesh, faces, RegionMode::PerIsland);
    let mut inverted: Vec<(usize, f64)> = Vec::new();
    for component in comps {
        let is_closed = component.iter().all(|&f| {
            safe_face_halves(mesh, f)
                .into_iter()
                .all(|h| mesh.h_face[(h ^ 1) as usize] != NONE)
        });
        if !is_closed {
            continue;
        }
        let volume = faces_volume(mesh, &component);
        if volume >= 0.0 {
            continue;
        }
        let inside: HashSet<i32> = component.iter().copied().collect();
        let others: Vec<i32> = faces
            .iter()
            .copied()
            .filter(|f| !inside.contains(f))
            .collect();
        let first_h = mesh.f_half[component[0] as usize];
        let probe = safe_position(mesh, mesh.h_vert[first_h as usize]).unwrap_or([0.0; 3]);
        if !others.is_empty() && winding_number_exact(mesh, &others, probe) > 0.5 {
            continue;
        }
        inverted.push((component.len(), volume));
    }
    if !inverted.is_empty() {
        let total_vol: f64 = inverted.iter().map(|&(_, v)| v).sum();
        let parts: Vec<String> = inverted
            .iter()
            .take(max_pairs)
            .map(|&(fc, vol)| format!("{{\"faces\":{fc},\"volume\":{}}}", fmt_f64(vol)))
            .collect();
        issues.push(ValidationIssue::new(
            "mesh-inverted",
            Severity::Error,
            format!(
                "{{\"components\":{},\"volume\":{},\"parts\":[{}]}}",
                inverted.len(),
                fmt_f64(total_vol),
                parts.join(","),
            ),
        ));
    }

    type EdgePosKey = ([u64; 3], [u64; 3]);
    let mut open_map: HashMap<EdgePosKey, Vec<i32>> = HashMap::new();
    let mut open_order: Vec<EdgePosKey> = Vec::new();
    for e in mesh.edges() {
        for h in [e * 2, e * 2 + 1] {
            if mesh.h_face[h as usize] != NONE {
                continue;
            }
            let a = pos_key(mesh, mesh.h_vert[h as usize]);
            let b = pos_key(mesh, mesh.h_vert[(h ^ 1) as usize]);
            let k = if a < b { (a, b) } else { (b, a) };
            open_map
                .entry(k)
                .or_insert_with(|| {
                    open_order.push(k);
                    Vec::new()
                })
                .push(h);
        }
    }
    let mut flipped: Vec<[i32; 2]> = Vec::new();
    for k in open_order {
        let halves = &open_map[&k];
        if halves.len() != 2 {
            continue;
        }
        let (h, g) = (halves[0], halves[1]);
        if pos_key(mesh, mesh.h_vert[h as usize]) != pos_key(mesh, mesh.h_vert[g as usize]) {
            continue;
        }
        let pair = [mesh.h_face[(h ^ 1) as usize], mesh.h_face[(g ^ 1) as usize]];
        if pair[0] != NONE
            && pair[1] != NONE
            && face_shape_key(mesh, pair[0]) != face_shape_key(mesh, pair[1])
        {
            flipped.push(pair);
        }
    }
    if !flipped.is_empty() {
        issues.push(ValidationIssue::new(
            "face-flipped",
            Severity::Warn,
            format!(
                "{{\"certainty\":\"confirmed\",\"edges\":{},\"pairs\":{}}}",
                flipped.len(),
                fmt_pair_list(&flipped[..flipped.len().min(max_pairs)]),
            ),
        ));
    }
}

fn t_junction_vertices(mesh: &EditMesh, tolerance: f64) -> Vec<i32> {
    struct OpenEdge {
        a: i32,
        b: i32,
        lo: f64,
        hi: f64,
        reach: f64,
    }
    let mut edges: Vec<OpenEdge> = Vec::new();
    let mut verts: HashSet<i32> = HashSet::new();
    for e in mesh.edges() {
        if !mesh.is_boundary_edge(e) {
            continue;
        }
        let [a, b] = mesh.edge_vertices(e);
        let (Some(pa), Some(pb)) = (safe_position(mesh, a), safe_position(mesh, b)) else {
            continue;
        };
        verts.insert(a);
        verts.insert(b);
        let reach = tolerance.max(0.002 * length(sub(pb, pa)));
        edges.push(OpenEdge {
            a,
            b,
            lo: pa[0].min(pb[0]) - reach,
            hi: pa[0].max(pb[0]) + reach,
            reach,
        });
    }
    if edges.is_empty() {
        return Vec::new();
    }
    edges.sort_by(|x, y| x.lo.total_cmp(&y.lo));
    let max_reach = edges.iter().map(|e| e.reach).fold(0.0_f64, f64::max);
    let mut sorted_verts: Vec<i32> = verts.into_iter().collect();
    sorted_verts.sort_unstable();
    let mut found = Vec::new();
    for v in sorted_verts {
        let p = mesh.position(v);
        for edge in &edges {
            if edge.lo > p[0] + max_reach {
                break;
            }
            if edge.hi < p[0] || edge.lo > p[0] || edge.a == v || edge.b == v {
                continue;
            }
            let pa = mesh.position(edge.a);
            let d = sub(mesh.position(edge.b), pa);
            let span = dot(d, d);
            if !(span > 0.0) {
                continue;
            }
            let t = dot(sub(p, pa), d) / span;
            let len = span.sqrt();
            if t * len <= edge.reach || (1.0 - t) * len <= edge.reach {
                continue;
            }
            let q = sub(p, [pa[0] + d[0] * t, pa[1] + d[1] * t, pa[2] + d[2] * t]);
            if length(q) <= edge.reach {
                found.push(v);
                break;
            }
        }
    }
    found
}

/// Distance from each face centroid to the nearest opposite-wall face along the reversed face
/// normal within `(minimum, max_width]`, matching `packages/modeling/src/thickness.ts::faceThickness`.
pub fn face_thickness_exact(mesh: &EditMesh, max_width: f64, minimum: f64) -> Vec<(i32, f64)> {
    if !(max_width > 0.0) {
        return Vec::new();
    }
    let faces = mesh.faces();
    let mut positions: Vec<f64> = Vec::new();
    let mut indices: Vec<u32> = Vec::new();
    let mut tri_face: Vec<i32> = Vec::new();
    for &f in &faces {
        let pts: Vec<Vec3> = mesh
            .face_vertices(f)
            .into_iter()
            .filter_map(|v| safe_position(mesh, v))
            .collect();
        if pts.len() < 3
            || !pts
                .iter()
                .all(|p| p[0].is_finite() && p[1].is_finite() && p[2].is_finite())
        {
            continue;
        }
        let Some(tris) = triangulate_loop(&pts) else {
            continue;
        };
        let base = (positions.len() / 3) as u32;
        for &p in &pts {
            positions.extend_from_slice(&p);
        }
        for ch in tris.chunks_exact(3) {
            indices.push(base + ch[0] as u32);
            indices.push(base + ch[1] as u32);
            indices.push(base + ch[2] as u32);
            tri_face.push(f);
        }
    }
    if indices.is_empty() {
        return Vec::new();
    }
    let Ok(bvh) = TriangleBvh::new(positions, indices, false) else {
        return Vec::new();
    };
    let mut normals: HashMap<i32, Vec3> = HashMap::with_capacity(faces.len());
    for &f in &faces {
        normals.insert(f, face_normal(mesh, f));
    }
    let parts = edge_components(mesh);

    let mut out: Vec<(i32, f64)> = Vec::new();
    for &f in &faces {
        let n = normals[&f];
        let back = [-n[0], -n[1], -n[2]];
        let origin = face_centroid(mesh, f);
        let Some(&own) = parts.of.get(&f) else {
            continue;
        };
        let mut inside_cache: HashMap<usize, bool> = HashMap::new();
        let hit = bvh.raycast_filtered(
            origin,
            back,
            Some(minimum),
            max_width,
            false,
            false,
            |tid| {
                let g = tri_face[tid as usize];
                if g == f || dot(back, normals[&g]) <= 0.0 {
                    return false;
                }
                let Some(&c) = parts.of.get(&g) else {
                    return false;
                };
                if c == own {
                    return true;
                }
                let inside = *inside_cache
                    .entry(c)
                    .or_insert_with(|| winding_number_exact(mesh, &parts.faces[c], origin) > 0.5);
                !inside
            },
        );
        if let Some(h) = hit {
            if h.t > minimum && h.t <= max_width {
                out.push((f, h.t));
            }
        }
    }
    out
}

fn check_thickness(
    mesh: &EditMesh,
    min_thickness: f64,
    tolerance: f64,
    max_pairs: usize,
    issues: &mut Vec<ValidationIssue>,
) {
    if !(min_thickness > 0.0) {
        return;
    }
    let thin: Vec<(i32, f64)> = face_thickness_exact(mesh, min_thickness, tolerance)
        .into_iter()
        .filter(|&(_, d)| d < min_thickness)
        .collect();
    if thin.is_empty() {
        return;
    }
    let thinnest = thin.iter().map(|&(_, d)| d).fold(f64::INFINITY, f64::min);
    let thin_faces: Vec<i32> = thin.iter().take(max_pairs).map(|&(f, _)| f).collect();
    issues.push(ValidationIssue::new(
        "thin-wall",
        Severity::Warn,
        format!(
            "{{\"minThickness\":{},\"count\":{},\"thinnest\":{},\"faces\":{}}}",
            fmt_f64(min_thickness),
            thin.len(),
            fmt_f64(thinnest),
            fmt_i32_list(&thin_faces),
        ),
    ));
}

fn check_slivers(
    mesh: &EditMesh,
    faces: &[i32],
    opt: &SliversOption,
    max_pairs: usize,
    issues: &mut Vec<ValidationIssue>,
) {
    if !opt.width_valid {
        issues.push(ValidationIssue::new(
            "face-degenerate",
            Severity::Error,
            format!(
                "{{\"reason\":\"invalid-width\",\"width\":{}}}",
                opt.width_raw_json
            ),
        ));
        return;
    }
    let region: Vec<i32> = match &opt.part {
        None => faces.to_vec(),
        Some(part) => part_faces(mesh, faces, part),
    };
    if let Some(part) = &opt.part {
        if region.is_empty() {
            issues.push(ValidationIssue::new(
                "face-degenerate",
                Severity::Error,
                format!(
                    "{{\"reason\":\"unknown-part\",\"part\":{}}}",
                    json_escape(part)
                ),
            ));
            return;
        }
    }
    let found: Vec<i32> = region
        .into_iter()
        .filter(|&f| {
            if !mesh.is_face_alive(f) {
                return false;
            }
            let pts: Vec<Vec3> = mesh
                .face_vertices(f)
                .into_iter()
                .filter_map(|v| safe_position(mesh, v))
                .collect();
            loop_width(&pts) <= opt.width
        })
        .collect();
    if found.is_empty() {
        return;
    }
    let part_field = match &opt.part {
        Some(p) => format!(",\"part\":{}", json_escape(p)),
        None => String::new(),
    };
    issues.push(ValidationIssue::new(
        "face-degenerate",
        Severity::Error,
        format!(
            "{{\"reason\":\"sliver\",\"width\":{}{part_field},\"count\":{},\"faces\":{}}}",
            fmt_f64(opt.width),
            found.len(),
            fmt_i32_list(&found[..found.len().min(max_pairs)]),
        ),
    ));
}

fn check_isolated_vertices(
    mesh: &EditMesh,
    faces: &[i32],
    max_pairs: usize,
    issues: &mut Vec<ValidationIssue>,
) {
    let mut used: HashSet<i32> = HashSet::new();
    for &f in faces {
        for h in safe_face_halves(mesh, f) {
            used.insert(mesh.h_vert[h as usize]);
        }
    }
    let isolated: Vec<i32> = mesh
        .vertices()
        .into_iter()
        .filter(|v| !used.contains(v))
        .collect();
    if !isolated.is_empty() {
        issues.push(ValidationIssue::new(
            "isolated-vertex",
            Severity::Warn,
            format!(
                "{{\"count\":{},\"vertices\":{}}}",
                isolated.len(),
                fmt_i32_list(&isolated[..isolated.len().min(max_pairs)]),
            ),
        ));
    }
}

/// Exact 2D triangle interior overlap matching `packages/modeling/src/predicates.ts::trianglesOverlap2d`.
fn triangles_overlap_2d_exact(a: &[[f64; 2]; 3], b: &[[f64; 2]; 3]) -> bool {
    let sign_o = |p: [f64; 2], q: [f64; 2], r: [f64; 2]| -> i32 {
        let v = orient2d(p[0], p[1], q[0], q[1], r[0], r[1]);
        if v > 0.0 {
            1
        } else if v < 0.0 {
            -1
        } else {
            0
        }
    };
    let strictly_inside = |p: [f64; 2], t: &[[f64; 2]; 3]| -> bool {
        sign_o(t[0], t[1], p) > 0 && sign_o(t[1], t[2], p) > 0 && sign_o(t[2], t[0], p) > 0
    };
    let centroid = |t: &[[f64; 2]; 3]| -> [f64; 2] {
        [
            (t[0][0] + t[1][0] + t[2][0]) / 3.0,
            (t[0][1] + t[1][1] + t[2][1]) / 3.0,
        ]
    };
    if strictly_inside(centroid(a), b) || strictly_inside(centroid(b), a) {
        return true;
    }
    for k in 0..3 {
        if strictly_inside(a[k], b) || strictly_inside(b[k], a) {
            return true;
        }
        let p = a[k];
        let q = a[(k + 1) % 3];
        for l in 0..3 {
            let r = b[l];
            let t = b[(l + 1) % 3];
            if sign_o(p, q, r) * sign_o(p, q, t) < 0 && sign_o(r, t, p) * sign_o(r, t, q) < 0 {
                return true;
            }
        }
    }
    false
}

/// Exact UV overlap pairs matching `packages/modeling/src/uv-overlap.ts::uvOverlapPairs`.
pub fn uv_overlap_pairs_exact(
    mesh: &EditMesh,
    faces: Option<&[i32]>,
    channel: CornerChannelKind,
) -> Vec<(i32, i32)> {
    if mesh.channels[channel as usize].is_none() {
        return Vec::new();
    }
    let all_faces;
    let face_slice: &[i32] = match faces {
        Some(slice) => slice,
        None => {
            all_faces = mesh.faces();
            &all_faces
        }
    };
    struct UvTri {
        face: i32,
        p: [[f64; 2]; 3],
        lo: f64,
        hi: f64,
    }
    let mut tris = Vec::new();
    for &f in face_slice {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let halves = safe_face_halves(mesh, f);
        let mut uvs = Vec::with_capacity(halves.len());
        let mut complete = true;
        for &h in &halves {
            if let Some(uv) = mesh.corner(channel, h) {
                uvs.push([uv[0] as f64, uv[1] as f64]);
            } else {
                complete = false;
                break;
            }
        }
        if !complete {
            continue;
        }
        let pts3: Vec<Vec3> = halves
            .iter()
            .filter_map(|&h| safe_position(mesh, mesh.h_vert[h as usize]))
            .collect();
        if pts3.len() != halves.len() {
            continue;
        }
        let Some(indices) = triangulate_loop(&pts3) else {
            continue;
        };
        for ch in indices.chunks_exact(3) {
            let mut p = [uvs[ch[0]], uvs[ch[1]], uvs[ch[2]]];
            let turn = orient2d(p[0][0], p[0][1], p[1][0], p[1][1], p[2][0], p[2][1]);
            if turn == 0.0 {
                continue;
            }
            if turn < 0.0 {
                p.reverse();
            }
            let lo = p[0][0].min(p[1][0]).min(p[2][0]);
            let hi = p[0][0].max(p[1][0]).max(p[2][0]);
            tris.push(UvTri { face: f, p, lo, hi });
        }
    }
    tris.sort_by(|a, b| a.lo.total_cmp(&b.lo));
    let mut seen: HashSet<(i32, i32)> = HashSet::new();
    let mut pairs: Vec<(i32, i32)> = Vec::new();
    for i in 0..tris.len() {
        let a = &tris[i];
        for b in tris.iter().skip(i + 1) {
            if b.lo >= a.hi {
                break;
            }
            if a.face == b.face {
                continue;
            }
            let lo = a.face.min(b.face);
            let hi = a.face.max(b.face);
            if seen.contains(&(lo, hi)) || !triangles_overlap_2d_exact(&a.p, &b.p) {
                continue;
            }
            seen.insert((lo, hi));
            pairs.push((lo, hi));
        }
    }
    pairs
}

fn check_quality_gates(
    mesh: &EditMesh,
    faces: &[i32],
    gates: Option<&[QualityGateOption]>,
    issues: &mut Vec<ValidationIssue>,
    ledger: &mut CoverageLedger,
) {
    let Some(gates) = gates else {
        ledger.off("mesh-quality", "not-requested");
        return;
    };
    let names: Vec<String> = gates.iter().map(|g| g.part.clone()).collect();
    ledger.set_subjects("mesh-quality", &names);
    for gate in gates {
        let region = part_faces(mesh, faces, &gate.part);
        if region.is_empty() {
            ledger.skip("mesh-quality", &gate.part, "missing-input");
            issues.push(ValidationIssue::new(
                "mesh-quality",
                Severity::Warn,
                format!(
                    "{{\"part\":{},\"reason\":\"unknown-part\"}}",
                    json_escape(&gate.part)
                ),
            ));
            continue;
        }
        ledger.mark_evaluated("mesh-quality", &gate.part);
        let parsed_limits = match &gate.limits {
            None => Ok(ResolvedQualityLimits::default()),
            Some(val) => ResolvedQualityLimits::from_json_value(val),
        };
        let measured = parsed_limits.and_then(|limits| mesh_quality_report(mesh, &region, &limits));
        match measured {
            Err(err) => {
                issues.push(ValidationIssue::new(
                    "mesh-quality",
                    Severity::Warn,
                    format!(
                        "{{\"part\":{},\"reason\":\"invalid-limits\",\"error\":{}}}",
                        json_escape(&gate.part),
                        json_escape(&err.to_string()),
                    ),
                ));
            }
            Ok(report) if !report.failed.is_empty() => {
                let failed: Vec<String> = report.failed.iter().map(|k| json_escape(k)).collect();
                issues.push(ValidationIssue::new(
                    "mesh-quality",
                    Severity::Warn,
                    format!(
                        "{{\"part\":{},\"failed\":[{}],\"report\":{}}}",
                        json_escape(&gate.part),
                        failed.join(","),
                        report.to_json(),
                    ),
                ));
            }
            Ok(_) => {}
        }
    }
}

fn check_shells(
    parts: &EdgeComponents,
    crossing: &[FaceContact],
    expected: Option<usize>,
    max_pairs: usize,
    issues: &mut Vec<ValidationIssue>,
) {
    let mut between: Vec<([i32; 2], [usize; 2])> = Vec::new();
    for c in crossing {
        let (Some(&ca), Some(&cb)) = (parts.of.get(&c.faces[0]), parts.of.get(&c.faces[1])) else {
            continue;
        };
        if ca != cb {
            between.push((c.faces, [ca, cb]));
        }
    }
    let list_json: String = {
        let items: Vec<String> = parts
            .faces
            .iter()
            .enumerate()
            .map(|(i, f)| {
                format!(
                    "{{\"component\":{i},\"faces\":{},\"closed\":{}}}",
                    f.len(),
                    if parts.closed[i] { "true" } else { "false" }
                )
            })
            .collect();
        format!("[{}]", items.join(","))
    };
    if !between.is_empty() {
        let pairs: Vec<String> = between
            .iter()
            .take(max_pairs)
            .map(|(fs, cs)| {
                format!(
                    "{{\"faces\":[{},{}],\"components\":[{},{}]}}",
                    fs[0], fs[1], cs[0], cs[1]
                )
            })
            .collect();
        issues.push(ValidationIssue::new(
            "shell-overlap",
            Severity::Error,
            format!(
                "{{\"reason\":\"crossing\",\"crossings\":{},\"pairs\":[{}],\"components\":{list_json},\"hint\":\"union the bodies (lowpoly / boolean union) and triangulate the result once\"}}",
                between.len(),
                pairs.join(","),
            ),
        ));
    }
    if let Some(exp) = expected {
        if parts.faces.len() != exp {
            issues.push(ValidationIssue::new(
                "shell-overlap",
                Severity::Warn,
                format!(
                    "{{\"reason\":\"component-count\",\"components\":{},\"expected\":{exp},\"list\":{list_json}}}",
                    parts.faces.len(),
                ),
            ));
        }
    }
}

fn check_contacts_and_shells(
    mesh: &EditMesh,
    faces: &[i32],
    opts: &CoreValidateOptions,
    issues: &mut Vec<ValidationIssue>,
    ledger: &mut CoverageLedger,
) {
    let parts = opts.shells.as_ref().map(|_| edge_components(mesh));
    let excused: Vec<(HashSet<i32>, HashSet<i32>)> = opts
        .excused_part_pairs
        .iter()
        .map(|(a, b)| {
            (
                part_faces(mesh, faces, a).into_iter().collect(),
                part_faces(mesh, faces, b).into_iter().collect(),
            )
        })
        .collect();
    let (raw_contacts, _) = face_contacts(mesh, usize::MAX, opts.tolerance, None);
    let all: Vec<FaceContact> = raw_contacts
        .into_iter()
        .filter(|c| {
            !excused.iter().any(|(a, b)| {
                (a.contains(&c.faces[0]) && b.contains(&c.faces[1]))
                    || (a.contains(&c.faces[1]) && b.contains(&c.faces[0]))
            })
        })
        .collect();
    let crossing: Vec<FaceContact> = all
        .iter()
        .copied()
        .filter(|c| c.contact == Contact::Cross)
        .collect();
    let touching: Vec<FaceContact> = all
        .iter()
        .copied()
        .filter(|c| c.contact == Contact::Touch)
        .collect();
    let total = all.len();
    let max_pairs = opts.max_contact_pairs;

    if !crossing.is_empty() {
        let pairs: Vec<[i32; 2]> = crossing.iter().take(max_pairs).map(|c| c.faces).collect();
        issues.push(ValidationIssue::new(
            "self-intersection",
            Severity::Warn,
            format!(
                "{{\"certainty\":\"confirmed\",\"pairs\":{},\"total\":{total},\"crossings\":{},\"touches\":{}}}",
                fmt_pair_list(&pairs),
                crossing.len(),
                touching.len(),
            ),
        ));
    }
    if let (Some(shell_opt), Some(parts)) = (&opts.shells, &parts) {
        check_shells(parts, &crossing, shell_opt.expected, max_pairs, issues);
        if !faces.is_empty() {
            ledger.run_mesh("shell-overlap");
        } else {
            ledger.off("shell-overlap", "missing-input");
        }
    } else {
        ledger.off("shell-overlap", "not-requested");
    }
    if opts.touches && !touching.is_empty() {
        let pairs: Vec<[i32; 2]> = touching.iter().take(max_pairs).map(|c| c.faces).collect();
        issues.push(ValidationIssue::new(
            "self-intersection",
            Severity::Info,
            format!(
                "{{\"certainty\":\"candidate\",\"pairs\":{},\"total\":{total},\"crossings\":{},\"touches\":{}}}",
                fmt_pair_list(&pairs),
                crossing.len(),
                touching.len(),
            ),
        ));
    }
}

// ---- Formatting helpers -------------------------------------------------------------------

fn fmt_i32_list(values: &[i32]) -> String {
    let mut out = String::with_capacity(values.len() * 4 + 2);
    out.push('[');
    for (i, v) in values.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&v.to_string());
    }
    out.push(']');
    out
}

fn fmt_pair_list(pairs: &[[i32; 2]]) -> String {
    let mut out = String::with_capacity(pairs.len() * 10 + 2);
    out.push('[');
    for (i, [a, b]) in pairs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('[');
        out.push_str(&a.to_string());
        out.push(',');
        out.push_str(&b.to_string());
        out.push(']');
    }
    out.push(']');
    out
}

// ---- Public entrypoint --------------------------------------------------------------------

/// Run every core `EditMesh` validation check matching `packages/modeling/src/validate.ts::validateMesh`
/// and return the structured `ValidationReport` JSON.
pub fn validate_mesh_core_json(mesh: &EditMesh, options_json: &str) -> Result<String, String> {
    let opts = parse_options_json(options_json)?;
    let faces = mesh.faces();
    let mut issues: Vec<ValidationIssue> = Vec::new();
    let mut ledger = CoverageLedger::new();

    // 1-3. Topology invariants, face geometry, and uv0 scan
    let scan = scan_faces(
        mesh,
        &faces,
        opts.tolerance,
        opts.max_contact_pairs,
        &mut issues,
    );
    for code in [
        "topology-loop",
        "topology-twin",
        "topology-dead-reference",
        "face-degenerate",
    ] {
        ledger.run_all(code, &scan.face_names);
    }
    ledger.run_subset("face-nonplanar", &scan.face_names, &scan.planar);
    for code in [
        "mesh-open",
        "mesh-inverted",
        "face-flipped",
        "self-intersection",
        "t-junction",
        "isolated-vertex",
    ] {
        if !faces.is_empty() {
            ledger.run_mesh(code);
        } else {
            ledger.off(code, "missing-input");
        }
    }

    // 4. Boundary scan + counts
    let boundary = boundary_scan(mesh);
    for e in boundary.dead {
        issues.push(ValidationIssue::new(
            "topology-dead-reference",
            Severity::Error,
            format!("{{\"edge\":{e}}}"),
        ));
    }
    let closed = boundary.boundary_edges == 0 && !faces.is_empty();
    let volume = if closed && !scan.fatal_oob {
        faces_volume(mesh, &faces)
    } else {
        0.0
    };
    if !closed && !faces.is_empty() {
        issues.push(ValidationIssue::new(
            "mesh-open",
            Severity::Info,
            format!("{{\"boundaryEdges\":{}}}", boundary.boundary_edges),
        ));
    }

    // 5. Orientation (inverted shells + flipped open-edge patches)
    if !scan.fatal_oob {
        check_orientation(mesh, &faces, opts.max_contact_pairs, &mut issues);
    }

    // 6. T-junctions
    let t_junctions = t_junction_vertices(mesh, opts.tolerance);
    if !opts.skip_t_junction_issue && !t_junctions.is_empty() {
        issues.push(ValidationIssue::new(
            "t-junction",
            Severity::Warn,
            format!(
                "{{\"count\":{},\"vertices\":{}}}",
                t_junctions.len(),
                fmt_i32_list(&t_junctions[..t_junctions.len().min(opts.max_contact_pairs)]),
            ),
        ));
    }

    // 9. Opt-in minThickness
    if let Some(min_thickness) = opts.min_thickness {
        if !scan.fatal_oob {
            check_thickness(
                mesh,
                min_thickness,
                opts.tolerance,
                opts.max_contact_pairs,
                &mut issues,
            );
        }
        ledger.run_mesh("thin-wall");
    } else {
        ledger.off("thin-wall", "not-requested");
    }

    // 10. Opt-in slivers
    if let Some(slivers_opt) = &opts.slivers {
        check_slivers(
            mesh,
            &faces,
            slivers_opt,
            opts.max_contact_pairs,
            &mut issues,
        );
    }

    // Isolated vertices
    check_isolated_vertices(mesh, &faces, opts.max_contact_pairs, &mut issues);

    // UV issues & coverage + 11. Opt-in uniqueUv
    if let Some(uv_issues) = scan.uv_issues {
        issues.extend(uv_issues);
    }
    let has_uv0 = mesh.channels[CornerChannelKind::Uv0 as usize].is_some();
    for code in ["uv-missing", "uv-degenerate"] {
        if has_uv0 {
            ledger.run_mesh(code);
        } else {
            ledger.off(code, "missing-input");
        }
    }
    if opts.unique_uv {
        if has_uv0 {
            let pairs: Vec<[i32; 2]> =
                uv_overlap_pairs_exact(mesh, Some(&faces), CornerChannelKind::Uv0)
                    .into_iter()
                    .map(|(a, b)| [a, b])
                    .collect();
            if !pairs.is_empty() {
                issues.push(ValidationIssue::new(
                    "uv-overlap",
                    Severity::Warn,
                    format!(
                        "{{\"pairs\":{},\"faces\":{}}}",
                        pairs.len(),
                        fmt_pair_list(&pairs[..pairs.len().min(opts.max_contact_pairs)]),
                    ),
                ));
            }
            ledger.run_mesh("uv-overlap");
        } else {
            ledger.off("uv-overlap", "missing-input");
        }
    } else {
        ledger.off("uv-overlap", "not-requested");
    }

    // 12. Opt-in mesh quality gates
    check_quality_gates(
        mesh,
        &faces,
        opts.quality.as_deref(),
        &mut issues,
        &mut ledger,
    );

    // 7 & 8. Face contacts (self-intersection) & opt-in shells (shell-overlap)
    if !scan.fatal_oob {
        check_contacts_and_shells(mesh, &faces, &opts, &mut issues, &mut ledger);
    } else if opts.shells.is_some() {
        ledger.off("shell-overlap", "missing-input");
    } else {
        ledger.off("shell-overlap", "not-requested");
    }

    let coverage = ledger.build();
    let pass = !coverage.checked.is_empty()
        && issues.iter().all(|issue| issue.severity != Severity::Error);

    let mut truncated = false;
    if let Some(limit) = opts.max_findings {
        if issues.len() > limit {
            issues.truncate(limit);
            truncated = true;
        }
    }

    let solid_field = if closed {
        format!(
            ",\"solid\":{{\"source\":\"mesh\",\"volume\":{}}}",
            fmt_f64(volume)
        )
    } else {
        String::new()
    };
    let truncated_field = if truncated { ",\"truncated\":true" } else { "" };
    let issues_json: Vec<String> = issues.iter().map(ValidationIssue::to_json).collect();

    Ok(format!(
        "{{\"pass\":{},\"faces\":{},\"edges\":{},\"vertices\":{},\"boundaryEdges\":{},\"nonManifoldEdges\":{},\"triangles\":{},\"quads\":{},\"ngons\":{},\"closed\":{},\"volume\":{}{solid_field},\"tJunctions\":{},\"issues\":[{}],\"coverage\":{}{truncated_field}}}",
        if pass { "true" } else { "false" },
        faces.len(),
        mesh.edge_count(),
        mesh.vertex_count(),
        boundary.boundary_edges,
        boundary.non_manifold_edges,
        scan.triangles,
        scan.quads,
        scan.ngons,
        if closed { "true" } else { "false" },
        fmt_f64(volume),
        fmt_i32_list(&t_junctions),
        issues_json.join(","),
        coverage.to_json(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::cleanup::triangulate_faces;
    use crate::ops::primitives::{append_box, append_cylinder, tag_faces, Attribution};
    use crate::ops::region::{extrude, RegionMode};
    use crate::ops::wave2::{flip_faces, weld};
    use crate::uv::{project_uv, ProjectionMode};

    fn clean_uv_box() -> EditMesh {
        let mut m = EditMesh::new();
        append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        let all = m.faces();
        project_uv(
            &mut m,
            &all,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        m
    }

    fn issue_codes(parsed: &JsonValue) -> Vec<String> {
        let Some(JsonValue::Array(arr)) = parsed.get("issues") else {
            return Vec::new();
        };
        arr.iter()
            .filter_map(|i| i.get("code").and_then(JsonValue::as_str).map(String::from))
            .collect()
    }

    #[test]
    fn clean_closed_box_passes_with_solid_volume_and_expected_coverage() {
        let m = clean_uv_box();
        let json = validate_mesh_core_json(&m, "{\"tolerance\":1e-6}").unwrap();
        let v = parse_json(&json).unwrap();
        assert_eq!(v.get("pass").and_then(JsonValue::as_bool), Some(true));
        assert_eq!(v.get("closed").and_then(JsonValue::as_bool), Some(true));
        assert_eq!(v.get("faces").and_then(JsonValue::as_f64), Some(6.0));
        assert_eq!(v.get("quads").and_then(JsonValue::as_f64), Some(6.0));
        assert_eq!(v.get("edges").and_then(JsonValue::as_f64), Some(12.0));
        assert_eq!(v.get("vertices").and_then(JsonValue::as_f64), Some(8.0));
        assert_eq!(
            v.get("boundaryEdges").and_then(JsonValue::as_f64),
            Some(0.0)
        );
        assert!((v.get("volume").and_then(JsonValue::as_f64).unwrap() - 1.0).abs() < 1e-9);
        assert_eq!(
            v.get("solid")
                .and_then(|s| s.get("source"))
                .and_then(JsonValue::as_str),
            Some("mesh")
        );
        assert!(issue_codes(&v).is_empty());
    }

    #[test]
    fn empty_mesh_checks_nothing_and_fails_pass() {
        let m = EditMesh::new();
        let json = validate_mesh_core_json(&m, "{}").unwrap();
        let v = parse_json(&json).unwrap();
        assert_eq!(v.get("pass").and_then(JsonValue::as_bool), Some(false));
        assert!(v.get("solid").is_none());
        let checked = match v.get("coverage").and_then(|c| c.get("checked")) {
            Some(JsonValue::Array(a)) => a.len(),
            _ => panic!("missing coverage.checked"),
        };
        assert_eq!(checked, 0);
    }

    #[test]
    fn detects_topology_corruption_degenerate_and_nonplanar_faces() {
        // topology-loop
        let mut m = clean_uv_box();
        let f0 = m.faces()[0];
        let h = m.f_half[f0 as usize];
        let nh = m.h_next[h as usize];
        m.h_prev[nh as usize] = nh;
        let v = parse_json(&validate_mesh_core_json(&m, "{}").unwrap()).unwrap();
        assert_eq!(v.get("pass").and_then(JsonValue::as_bool), Some(false));
        assert!(issue_codes(&v).contains(&"topology-loop".to_string()));

        // topology-twin
        let mut m = clean_uv_box();
        let h = m.f_half[m.faces()[0] as usize];
        let nv = m.add_vertex(9.0, 9.0, 9.0).unwrap();
        m.h_vert[(h ^ 1) as usize] = nv;
        let v = parse_json(&validate_mesh_core_json(&m, "{}").unwrap()).unwrap();
        assert!(issue_codes(&v).contains(&"topology-twin".to_string()));

        // topology-dead-reference
        let mut m = clean_uv_box();
        let dead_v = m.face_vertices(m.faces()[0])[0];
        m.remove_vertex(dead_v);
        let v = parse_json(&validate_mesh_core_json(&m, "{}").unwrap()).unwrap();
        assert!(issue_codes(&v).contains(&"topology-dead-reference".to_string()));

        // face-degenerate + planar unchecked as unsupported
        let mut m = clean_uv_box();
        for vert in m.face_vertices(m.faces()[0]) {
            m.set_position(vert, 0.0, 0.0, 0.0);
        }
        let v = parse_json(&validate_mesh_core_json(&m, "{}").unwrap()).unwrap();
        assert!(issue_codes(&v).contains(&"face-degenerate".to_string()));
        let unchecked = match v.get("coverage").and_then(|c| c.get("unchecked")) {
            Some(JsonValue::Array(a)) => a,
            _ => panic!("missing unchecked"),
        };
        assert!(unchecked.iter().any(|u| {
            u.get("code").and_then(JsonValue::as_str) == Some("face-nonplanar")
                && u.get("reason").and_then(JsonValue::as_str) == Some("unsupported")
        }));

        // face-nonplanar
        let mut m = clean_uv_box();
        let vert = m.face_vertices(m.faces()[0])[0];
        let p = m.position(vert);
        m.set_position(vert, p[0] + 0.2, p[1] + 0.2, p[2] + 0.2);
        let v = parse_json(&validate_mesh_core_json(&m, "{}").unwrap()).unwrap();
        assert!(issue_codes(&v).contains(&"face-nonplanar".to_string()));
    }

    #[test]
    fn detects_inverted_shell_cavity_exemption_and_flipped_patch() {
        // Inverted single box
        let mut m = clean_uv_box();
        let all = m.faces();
        flip_faces(&mut m, &all).unwrap();
        let v = parse_json(&validate_mesh_core_json(&m, "{}").unwrap()).unwrap();
        assert_eq!(v.get("pass").and_then(JsonValue::as_bool), Some(false));
        assert!(issue_codes(&v).contains(&"mesh-inverted".to_string()));

        // Cavity inside an outer box is NOT inverted, and triggers thin-wall
        let mut cavity = EditMesh::new();
        append_box(
            &mut cavity,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        let inner_faces = append_box(
            &mut cavity,
            [0.996, 0.996, 0.996],
            [1, 1, 1],
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        flip_faces(&mut cavity, &inner_faces).unwrap();
        let v = parse_json(
            &validate_mesh_core_json(&cavity, "{\"tolerance\":1e-6,\"minThickness\":0.005}")
                .unwrap(),
        )
        .unwrap();
        assert!(!issue_codes(&v).contains(&"mesh-inverted".to_string()));
        assert!(issue_codes(&v).contains(&"thin-wall".to_string()));

        // Flipped open-edge patch
        let mut patch = EditMesh::new();
        let v0 = patch.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = patch.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = patch.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v3 = patch.add_vertex(0.0, 1.0, 0.0).unwrap();
        patch.add_face(&[v0, v1, v2, v3], 0).unwrap();
        let w0 = patch.add_vertex(1.0, 0.0, 0.0).unwrap();
        let w1 = patch.add_vertex(1.0, 1.0, 0.0).unwrap();
        let w2 = patch.add_vertex(2.0, 1.0, 0.0).unwrap();
        let w3 = patch.add_vertex(2.0, 0.0, 0.0).unwrap();
        patch.add_face(&[w0, w1, w2, w3], 0).unwrap();
        let v = parse_json(&validate_mesh_core_json(&patch, "{}").unwrap()).unwrap();
        assert!(issue_codes(&v).contains(&"face-flipped".to_string()));
    }

    #[test]
    fn detects_t_junction_isolated_vertex_uv_missing_uv_degenerate_and_uv_overlap() {
        // T-junction
        let mut tj = EditMesh::new();
        let a0 = tj.add_vertex(0.0, 0.0, 0.0).unwrap();
        let a1 = tj.add_vertex(2.0, 0.0, 0.0).unwrap();
        let a2 = tj.add_vertex(2.0, 1.0, 0.0).unwrap();
        let a3 = tj.add_vertex(0.0, 1.0, 0.0).unwrap();
        tj.add_face(&[a0, a1, a2, a3], 0).unwrap();
        let b0 = tj.add_vertex(0.0, 1.0, 0.0).unwrap();
        let b1 = tj.add_vertex(1.0, 1.0, 0.0).unwrap();
        let b2 = tj.add_vertex(1.0, 2.0, 0.0).unwrap();
        let b3 = tj.add_vertex(0.0, 2.0, 0.0).unwrap();
        tj.add_face(&[b0, b1, b2, b3], 0).unwrap();
        let c0 = tj.add_vertex(1.0, 1.0, 0.0).unwrap();
        let c1 = tj.add_vertex(2.0, 1.0, 0.0).unwrap();
        let c2 = tj.add_vertex(2.0, 2.0, 0.0).unwrap();
        let c3 = tj.add_vertex(1.0, 2.0, 0.0).unwrap();
        tj.add_face(&[c0, c1, c2, c3], 0).unwrap();
        weld(&mut tj, 1e-9).unwrap();
        let v = parse_json(&validate_mesh_core_json(&tj, "{\"tolerance\":1e-6}").unwrap()).unwrap();
        assert!(issue_codes(&v).contains(&"t-junction".to_string()));

        // uv-missing + isolated-vertex
        let mut m = clean_uv_box();
        let top = m.faces()[0];
        extrude(&mut m, &[top], 1.0, RegionMode::Merged, 0).unwrap();
        m.add_vertex(5.0, 5.0, 5.0).unwrap();
        let v = parse_json(&validate_mesh_core_json(&m, "{}").unwrap()).unwrap();
        assert!(issue_codes(&v).contains(&"uv-missing".to_string()));
        assert!(issue_codes(&v).contains(&"isolated-vertex".to_string()));

        // uv-degenerate (planar Y projection on cylinder sides)
        let mut cyl = EditMesh::new();
        append_cylinder(
            &mut cyl,
            1.0,
            1.0,
            1.0,
            8,
            1,
            false,
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        let all = cyl.faces();
        project_uv(
            &mut cyl,
            &all,
            ProjectionMode::Planar,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        let v =
            parse_json(&validate_mesh_core_json(&cyl, "{\"tolerance\":1e-6}").unwrap()).unwrap();
        assert!(issue_codes(&v).contains(&"uv-degenerate".to_string()));

        // uv-overlap
        let mut ov = EditMesh::new();
        let p0 = ov.add_vertex(0.0, 0.0, 0.0).unwrap();
        let p1 = ov.add_vertex(1.0, 0.0, 0.0).unwrap();
        let p2 = ov.add_vertex(1.0, 1.0, 0.0).unwrap();
        let p3 = ov.add_vertex(0.0, 1.0, 0.0).unwrap();
        ov.add_face(&[p0, p1, p2, p3], 0).unwrap();
        let q0 = ov.add_vertex(0.5, 0.5, 1.0).unwrap();
        let q1 = ov.add_vertex(1.5, 0.5, 1.0).unwrap();
        let q2 = ov.add_vertex(1.5, 1.5, 1.0).unwrap();
        let q3 = ov.add_vertex(0.5, 1.5, 1.0).unwrap();
        ov.add_face(&[q0, q1, q2, q3], 0).unwrap();
        let all = ov.faces();
        project_uv(
            &mut ov,
            &all,
            ProjectionMode::Planar,
            2,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        let v = parse_json(&validate_mesh_core_json(&ov, "{\"uniqueUv\":true}").unwrap()).unwrap();
        assert!(issue_codes(&v).contains(&"uv-overlap".to_string()));
    }

    #[test]
    fn detects_self_intersection_shells_slivers_and_quality_gates() {
        // Two crossing boxes -> self-intersection + shell-overlap error + component-count warn
        let mut m = EditMesh::new();
        let fa = append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let fb = append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.5, 0.25, 0.25],
            Attribution::default(),
        )
        .unwrap();
        tag_faces(&mut m, &fa, "a").unwrap();
        tag_faces(&mut m, &fb, "b").unwrap();

        let v = parse_json(
            &validate_mesh_core_json(
                &m,
                "{\"tolerance\":1e-6,\"shells\":{\"expected\":1},\"quality\":[{\"part\":\"missing\"}]}",
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(v.get("pass").and_then(JsonValue::as_bool), Some(false));
        let codes = issue_codes(&v);
        assert!(codes.contains(&"self-intersection".to_string()));
        assert!(codes.contains(&"shell-overlap".to_string()));
        assert!(codes.contains(&"mesh-quality".to_string()));

        // Excusing part pair [a, b] suppresses crossing between a and b
        let excused = parse_json(
            &validate_mesh_core_json(
                &m,
                "{\"tolerance\":1e-6,\"excusedPartPairs\":[[\"a\",\"b\"]]}",
            )
            .unwrap(),
        )
        .unwrap();
        assert!(!issue_codes(&excused).contains(&"self-intersection".to_string()));

        // Sliver check + quality gate on stretched triangulated strip
        let mut thin = EditMesh::new();
        let fs = append_box(
            &mut thin,
            [10.0, 0.001, 1.0],
            [1, 1, 1],
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        tag_faces(&mut thin, &fs, "strip").unwrap();
        triangulate_faces(&mut thin, &fs).unwrap();
        // Without caller quality limits, stretched geometry does not emit default mesh-quality warnings.
        let v_unjudged = parse_json(
            &validate_mesh_core_json(
                &thin,
                "{\"slivers\":{\"width\":0.01,\"part\":\"strip\"},\"quality\":[{\"part\":\"strip\"}]}",
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(v_unjudged.get("pass").and_then(JsonValue::as_bool), Some(false));
        assert!(issue_codes(&v_unjudged).contains(&"face-degenerate".to_string()));
        assert!(!issue_codes(&v_unjudged).contains(&"mesh-quality".to_string()));

        // With explicit caller limits, mesh-quality reports the violated limit.
        let v = parse_json(
            &validate_mesh_core_json(
                &thin,
                "{\"slivers\":{\"width\":0.01,\"part\":\"strip\"},\"quality\":[{\"part\":\"strip\",\"limits\":{\"aspectP90\":4}}]}",
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(v.get("pass").and_then(JsonValue::as_bool), Some(false));
        assert!(issue_codes(&v).contains(&"face-degenerate".to_string()));
        assert!(issue_codes(&v).contains(&"mesh-quality".to_string()));
    }

    #[test]
    fn face_thickness_exact_and_uv_overlap_pairs_exact_direct_api() {
        // 1x0.2x1 slab: top/bottom faces have thickness 0.2, side faces have thickness 1.0
        let mut slab = EditMesh::new();
        append_box(
            &mut slab,
            [1.0, 0.2, 1.0],
            [1, 1, 1],
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        let all = face_thickness_exact(&slab, 2.0, 1e-12);
        assert_eq!(all.len(), 6);
        let thin_only = face_thickness_exact(&slab, 0.2, 1e-12);
        assert_eq!(thin_only.len(), 2);
        for &(_, d) in &thin_only {
            assert!((d - 0.2).abs() < 1e-12);
        }
        assert!(face_thickness_exact(&slab, 0.0, 1e-12).is_empty());

        // Overlapping UV quads: None scans all faces, Some(subset) scans only subset
        let mut ov = EditMesh::new();
        let p0 = ov.add_vertex(0.0, 0.0, 0.0).unwrap();
        let p1 = ov.add_vertex(1.0, 0.0, 0.0).unwrap();
        let p2 = ov.add_vertex(1.0, 1.0, 0.0).unwrap();
        let p3 = ov.add_vertex(0.0, 1.0, 0.0).unwrap();
        let f0 = ov.add_face(&[p0, p1, p2, p3], 0).unwrap();
        let q0 = ov.add_vertex(0.5, 0.5, 1.0).unwrap();
        let q1 = ov.add_vertex(1.5, 0.5, 1.0).unwrap();
        let q2 = ov.add_vertex(1.5, 1.5, 1.0).unwrap();
        let q3 = ov.add_vertex(0.5, 1.5, 1.0).unwrap();
        let f1 = ov.add_face(&[q0, q1, q2, q3], 0).unwrap();
        let faces = ov.faces();
        project_uv(&mut ov, &faces, ProjectionMode::Planar, 2, 1.0, CornerChannelKind::Uv0)
            .unwrap();
        let pairs_all = uv_overlap_pairs_exact(&ov, None, CornerChannelKind::Uv0);
        assert_eq!(pairs_all, vec![(f0.min(f1), f0.max(f1))]);
        let pairs_single = uv_overlap_pairs_exact(&ov, Some(&[f0]), CornerChannelKind::Uv0);
        assert!(pairs_single.is_empty());
        let pairs_missing = uv_overlap_pairs_exact(&ov, None, CornerChannelKind::Uv1);
        assert!(pairs_missing.is_empty());
    }
}
