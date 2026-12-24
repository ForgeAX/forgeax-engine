//! Triangle tiling quality report with exact semantic parity to
//! `packages/modeling/src/mesh-quality.ts` (`meshQuality`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;

use crate::dmath::{atan2, hypot3};
use crate::mesh::geom::{cross, dot, sub, Vec3};
use crate::mesh::{EditMesh, NONE};

const EPSILON: f64 = 1e-9;

/// Optional threshold overrides matching `Partial<MeshQualityLimits>` in `mesh-quality.ts`.
/// Omitted limits are not evaluated (no default judgments).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct QualityReportLimits {
    pub aspect_p50: Option<f64>,
    pub aspect_p90: Option<f64>,
    pub over6: Option<f64>,
    pub min_angle_p10: Option<f64>,
    pub bad_valence: Option<f64>,
    pub size_ratio_p95: Option<f64>,
    pub flow_p75: Option<f64>,
    pub flow_skipped: Option<f64>,
    pub flow_border_share: Option<f64>,
}

/// Resolved caller-specified quality thresholds matching `Partial<MeshQualityLimits>` in
/// `mesh-quality.ts`. Only limits explicitly provided by the caller are present and checked.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ResolvedQualityLimits {
    pub aspect_p50: Option<f64>,
    pub aspect_p90: Option<f64>,
    pub over6: Option<f64>,
    pub min_angle_p10: Option<f64>,
    pub bad_valence: Option<f64>,
    pub size_ratio_p95: Option<f64>,
    pub flow_p75: Option<f64>,
    pub flow_skipped: Option<f64>,
    pub flow_border_share: Option<f64>,
}

impl ResolvedQualityLimits {
    /// Validate explicitly provided limits (each present limit must be finite and `>= 0`).
    pub fn from_partial(partial: &QualityReportLimits) -> Result<Self, QualityReportError> {
        let resolved = Self {
            aspect_p50: partial.aspect_p50,
            aspect_p90: partial.aspect_p90,
            over6: partial.over6,
            min_angle_p10: partial.min_angle_p10,
            bad_valence: partial.bad_valence,
            size_ratio_p95: partial.size_ratio_p95,
            flow_p75: partial.flow_p75,
            flow_skipped: partial.flow_skipped,
            flow_border_share: partial.flow_border_share,
        };
        resolved.validate()?;
        Ok(resolved)
    }

    pub fn validate(&self) -> Result<(), QualityReportError> {
        let fields = [
            ("aspectP50", self.aspect_p50),
            ("aspectP90", self.aspect_p90),
            ("over6", self.over6),
            ("minAngleP10", self.min_angle_p10),
            ("badValence", self.bad_valence),
            ("sizeRatioP95", self.size_ratio_p95),
            ("flowP75", self.flow_p75),
            ("flowSkipped", self.flow_skipped),
            ("flowBorderShare", self.flow_border_share),
        ];
        for (name, opt_value) in fields {
            if let Some(value) = opt_value {
                if !(value.is_finite() && value >= 0.0) {
                    return Err(QualityReportError::InvalidLimit {
                        name: name.to_string(),
                    });
                }
            }
        }
        Ok(())
    }

    pub(crate) fn from_json_value(value: &JsonValue) -> Result<Self, QualityReportError> {
        let entries = match value {
            JsonValue::Null => return Ok(Self::default()),
            JsonValue::Object(entries) => entries,
            _ => {
                return Err(QualityReportError::InvalidJson(
                    "limits must be a JSON object".to_string(),
                ));
            }
        };
        let mut resolved = Self::default();
        let mut extra_bad: Option<String> = None;
        for (key, val) in entries {
            let num = match val {
                JsonValue::Number(v, _) if v.is_finite() && *v >= 0.0 => Some(*v),
                _ => None,
            };
            match key.as_str() {
                "aspectP50" => resolved.aspect_p50 = Some(num.unwrap_or(f64::NAN)),
                "aspectP90" => resolved.aspect_p90 = Some(num.unwrap_or(f64::NAN)),
                "over6" => resolved.over6 = Some(num.unwrap_or(f64::NAN)),
                "minAngleP10" => resolved.min_angle_p10 = Some(num.unwrap_or(f64::NAN)),
                "badValence" => resolved.bad_valence = Some(num.unwrap_or(f64::NAN)),
                "sizeRatioP95" => resolved.size_ratio_p95 = Some(num.unwrap_or(f64::NAN)),
                "flowP75" => resolved.flow_p75 = Some(num.unwrap_or(f64::NAN)),
                "flowSkipped" => resolved.flow_skipped = Some(num.unwrap_or(f64::NAN)),
                "flowBorderShare" => resolved.flow_border_share = Some(num.unwrap_or(f64::NAN)),
                other => {
                    if num.is_none() && extra_bad.is_none() {
                        extra_bad = Some(other.to_string());
                    }
                }
            }
        }
        resolved.validate()?;
        if let Some(name) = extra_bad {
            return Err(QualityReportError::InvalidLimit { name });
        }
        Ok(resolved)
    }

    pub fn to_json(&self) -> String {
        let fields = [
            ("aspectP50", self.aspect_p50),
            ("aspectP90", self.aspect_p90),
            ("over6", self.over6),
            ("minAngleP10", self.min_angle_p10),
            ("badValence", self.bad_valence),
            ("sizeRatioP95", self.size_ratio_p95),
            ("flowP75", self.flow_p75),
            ("flowSkipped", self.flow_skipped),
            ("flowBorderShare", self.flow_border_share),
        ];
        let mut parts = Vec::new();
        for (name, opt_value) in fields {
            if let Some(value) = opt_value {
                parts.push(format!("\"{name}\":{}", fmt_f64(value)));
            }
        }
        format!("{{{}}}", parts.join(","))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum QualityReportError {
    InvalidLimit { name: String },
    NonFiniteVertex { face: i32, vertex: i32 },
    InvalidJson(String),
}

impl fmt::Display for QualityReportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidLimit { name } => write!(f, "limits.{name} is a finite number >= 0"),
            Self::NonFiniteVertex { .. } => write!(f, "every measured vertex position is finite"),
            Self::InvalidJson(msg) => write!(f, "{msg}"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AspectStats {
    pub p50: f64,
    pub p90: f64,
    pub max: f64,
    pub over6: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MinAngleStats {
    pub p10: f64,
    pub min: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ValenceStats {
    pub interior: usize,
    pub bad: f64,
    pub by_valence: BTreeMap<usize, usize>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SizeRatioStats {
    pub p95: f64,
    pub max: f64,
}

/// Typed mesh quality report matching `MeshQualityReport` in `mesh-quality.ts` (without `flow`).
#[derive(Debug, Clone, PartialEq)]
pub struct MeshQualityReport {
    pub triangles: usize,
    pub ngons: usize,
    pub area: f64,
    pub density: f64,
    pub aspect: AspectStats,
    pub min_angle: MinAngleStats,
    pub valence: ValenceStats,
    pub size_ratio: SizeRatioStats,
    pub limits: ResolvedQualityLimits,
    pub failed: Vec<&'static str>,
}

impl MeshQualityReport {
    /// Serialize to JSON matching TS `MeshQualityReport` verbatim (omitting optional `flow`).
    pub fn to_json(&self) -> String {
        let mut by_val = String::new();
        for (i, (k, v)) in self.valence.by_valence.iter().enumerate() {
            if i > 0 {
                by_val.push(',');
            }
            by_val.push('"');
            by_val.push_str(&k.to_string());
            by_val.push_str("\":");
            by_val.push_str(&v.to_string());
        }
        let mut failed_json = String::new();
        for (i, key) in self.failed.iter().enumerate() {
            if i > 0 {
                failed_json.push(',');
            }
            failed_json.push_str(&json_escape(key));
        }
        format!(
            "{{\"triangles\":{},\"ngons\":{},\"area\":{},\"density\":{},\"aspect\":{{\"p50\":{},\"p90\":{},\"max\":{},\"over6\":{}}},\"minAngle\":{{\"p10\":{},\"min\":{}}},\"valence\":{{\"interior\":{},\"bad\":{},\"byValence\":{{{}}}}},\"sizeRatio\":{{\"p95\":{},\"max\":{}}},\"limits\":{},\"failed\":[{}]}}",
            self.triangles,
            self.ngons,
            fmt_f64(self.area),
            fmt_f64(self.density),
            fmt_f64(self.aspect.p50),
            fmt_f64(self.aspect.p90),
            fmt_f64(self.aspect.max),
            fmt_f64(self.aspect.over6),
            fmt_f64(self.min_angle.p10),
            fmt_f64(self.min_angle.min),
            self.valence.interior,
            fmt_f64(self.valence.bad),
            by_val,
            fmt_f64(self.size_ratio.p95),
            fmt_f64(self.size_ratio.max),
            self.limits.to_json(),
            failed_json,
        )
    }
}

/// Value at fraction `q` of sorted slice (`index = floor(q * (n - 1))`).
#[inline]
fn quantile(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        0.0
    } else {
        let idx = (q * ((sorted.len() - 1) as f64)).floor() as usize;
        sorted[idx]
    }
}

#[inline]
fn dist3(p: Vec3, q: Vec3) -> f64 {
    hypot3(p[0] - q[0], p[1] - q[1], p[2] - q[2])
}

#[inline]
fn triangle_area(a: Vec3, b: Vec3, c: Vec3) -> f64 {
    let cp = cross(sub(b, a), sub(c, a));
    hypot3(cp[0], cp[1], cp[2]) * 0.5
}

#[inline]
fn triangle_aspect(a: Vec3, b: Vec3, c: Vec3, area: f64) -> f64 {
    if !(area > 0.0) {
        return f64::INFINITY;
    }
    let ab = sub(b, a);
    let ac = sub(c, a);
    let bc = sub(c, b);
    dot(ab, ab).max(dot(ac, ac)).max(dot(bc, bc)) / (2.0 * area)
}

#[inline]
fn smallest_angle_deg(edges: [f64; 3]) -> f64 {
    let mut smallest = 180.0_f64;
    for i in 0..3 {
        let opposite = edges[i];
        let p = edges[(i + 1) % 3];
        let q = edges[(i + 2) % 3];
        let cos = if p > 0.0 && q > 0.0 {
            (p * p + q * q - opposite * opposite) / (2.0 * p * q)
        } else {
            1.0
        };
        let k = cos.clamp(-1.0, 1.0);
        let angle = (atan2((1.0 - k * k).sqrt(), k) * 180.0) / std::f64::consts::PI;
        if angle < smallest {
            smallest = angle;
        }
    }
    smallest
}

#[inline]
fn above_limit(value: f64, limit: f64) -> bool {
    value > limit + EPSILON * limit.max(1.0)
}

fn check_finite_vertices(mesh: &EditMesh, faces: &[i32]) -> Result<(), QualityReportError> {
    for &f in faces {
        for v in mesh.face_vertices(f) {
            let p = mesh.position(v);
            if !(p[0].is_finite() && p[1].is_finite() && p[2].is_finite()) {
                return Err(QualityReportError::NonFiniteVertex { face: f, vertex: v });
            }
        }
    }
    Ok(())
}

fn compute_valence_stats(mesh: &EditMesh, faces: &[i32], region: &HashSet<i32>) -> ValenceStats {
    let mut around: HashMap<i32, Vec<i32>> = HashMap::new();
    let mut open: HashSet<i32> = HashSet::new();
    for f in mesh.faces() {
        for h in mesh.face_halves(f) {
            if mesh.h_face[(h ^ 1) as usize] == NONE {
                open.insert(mesh.h_vert[h as usize]);
                open.insert(mesh.h_vert[mesh.h_next[h as usize] as usize]);
            }
        }
        for v in mesh.face_vertices(f) {
            around.entry(v).or_default().push(f);
        }
    }

    let mut by_valence: BTreeMap<usize, usize> = BTreeMap::new();
    let mut interior = 0usize;
    let mut bad = 0usize;
    let mut seen: HashSet<i32> = HashSet::new();
    let mut neighbours: HashSet<i32> = HashSet::new();
    for &f in faces {
        for v in mesh.face_vertices(f) {
            if !seen.insert(v) {
                continue;
            }
            if open.contains(&v) {
                continue;
            }
            let Some(incident) = around.get(&v) else {
                continue;
            };
            if !incident.iter().all(|g| region.contains(g)) {
                continue;
            }
            neighbours.clear();
            for &g in incident {
                let vs = mesh.face_vertices(g);
                if let Some(i) = vs.iter().position(|&x| x == v) {
                    let n = vs.len();
                    neighbours.insert(vs[(i + 1) % n]);
                    neighbours.insert(vs[(i + n - 1) % n]);
                }
            }
            let valence = neighbours.len();
            interior += 1;
            *by_valence.entry(valence).or_insert(0) += 1;
            if valence == 3 || valence >= 9 {
                bad += 1;
            }
        }
    }

    ValenceStats {
        interior,
        bad: if interior == 0 {
            0.0
        } else {
            (bad as f64) / (interior as f64)
        },
        by_valence,
    }
}

fn compute_size_ratios(
    mesh: &EditMesh,
    faces: &[i32],
    scale: &HashMap<i32, f64>,
) -> SizeRatioStats {
    let mut ratios: Vec<f64> = Vec::new();
    for &f in faces {
        let Some(&own) = scale.get(&f) else {
            continue;
        };
        if !(own > 0.0) {
            continue;
        }
        for h in mesh.face_halves(f) {
            let g = mesh.h_face[(h ^ 1) as usize];
            if g > f {
                if let Some(&other) = scale.get(&g) {
                    if other > 0.0 {
                        ratios.push(own.max(other) / own.min(other));
                    }
                }
            }
        }
    }
    ratios.sort_by(f64::total_cmp);
    SizeRatioStats {
        p95: quantile(&ratios, 0.95),
        max: ratios.last().copied().unwrap_or(0.0),
    }
}

/// Measure triangle tiling quality on `faces` of `mesh` against `limits`.
pub fn mesh_quality_report(
    mesh: &EditMesh,
    faces: &[i32],
    limits: &ResolvedQualityLimits,
) -> Result<MeshQualityReport, QualityReportError> {
    limits.validate()?;
    check_finite_vertices(mesh, faces)?;

    let region: HashSet<i32> = faces.iter().copied().collect();
    let mut aspects: Vec<f64> = Vec::with_capacity(faces.len());
    let mut angles: Vec<f64> = Vec::with_capacity(faces.len());
    let mut scale: HashMap<i32, f64> = HashMap::with_capacity(faces.len());
    let mut area = 0.0_f64;
    let mut ngons = 0usize;

    for &f in faces {
        let vs = mesh.face_vertices(f);
        if vs.len() != 3 {
            ngons += 1;
            continue;
        }
        let a = mesh.position(vs[0]);
        let b = mesh.position(vs[1]);
        let c = mesh.position(vs[2]);
        let e = [dist3(b, c), dist3(c, a), dist3(a, b)];
        let tri_area = triangle_area(a, b, c);
        area += tri_area;
        aspects.push(triangle_aspect(a, b, c, tri_area));
        angles.push(smallest_angle_deg(e));
        scale.insert(f, (e[0] + e[1] + e[2]) / 3.0);
    }

    aspects.sort_by(f64::total_cmp);
    angles.sort_by(f64::total_cmp);

    let triangles = aspects.len();
    let over6_count = aspects.iter().filter(|&&x| x > 6.0).count();
    let aspect = AspectStats {
        p50: quantile(&aspects, 0.5),
        p90: quantile(&aspects, 0.9),
        max: aspects.last().copied().unwrap_or(0.0),
        over6: if triangles == 0 {
            0.0
        } else {
            (over6_count as f64) / (triangles as f64)
        },
    };
    let min_angle = MinAngleStats {
        p10: quantile(&angles, 0.1),
        min: angles.first().copied().unwrap_or(0.0),
    };
    let valence = compute_valence_stats(mesh, faces, &region);
    let size_ratio = compute_size_ratios(mesh, faces, &scale);

    let mut failed: Vec<&'static str> = Vec::new();
    if let Some(lim) = limits.aspect_p50 {
        if above_limit(aspect.p50, lim) {
            failed.push("aspectP50");
        }
    }
    if let Some(lim) = limits.aspect_p90 {
        if above_limit(aspect.p90, lim) {
            failed.push("aspectP90");
        }
    }
    if let Some(lim) = limits.over6 {
        if above_limit(aspect.over6, lim) {
            failed.push("over6");
        }
    }
    if let Some(lim) = limits.min_angle_p10 {
        if above_limit(lim, min_angle.p10) {
            failed.push("minAngleP10");
        }
    }
    if let Some(lim) = limits.bad_valence {
        if above_limit(valence.bad, lim) {
            failed.push("badValence");
        }
    }
    if let Some(lim) = limits.size_ratio_p95 {
        if above_limit(size_ratio.p95, lim) {
            failed.push("sizeRatioP95");
        }
    }

    Ok(MeshQualityReport {
        triangles,
        ngons,
        area,
        density: if area > 0.0 {
            (triangles as f64) / area
        } else {
            0.0
        },
        aspect,
        min_angle,
        valence,
        size_ratio,
        limits: *limits,
        failed,
    })
}

/// Parse `limits_json` into `ResolvedQualityLimits` (empty string or `"{}"` yields defaults).
pub fn parse_limits_json(limits_json: &str) -> Result<ResolvedQualityLimits, QualityReportError> {
    let trimmed = limits_json.trim();
    if trimmed.is_empty() {
        return Ok(ResolvedQualityLimits::default());
    }
    let val = parse_json(trimmed).map_err(QualityReportError::InvalidJson)?;
    ResolvedQualityLimits::from_json_value(&val)
}

/// Compute `meshQuality` over `face_ids` (or all live faces when `None`) and return JSON
/// matching TS `MeshQualityReport` verbatim (omitting optional `flow`).
pub fn mesh_quality_report_json(
    mesh: &EditMesh,
    face_ids: Option<&[u32]>,
    limits_json: &str,
) -> Result<String, String> {
    let limits = parse_limits_json(limits_json).map_err(|e| e.to_string())?;
    let owned_faces: Vec<i32> = match face_ids {
        None => mesh.faces(),
        Some(ids) => ids
            .iter()
            .map(|&id| id as i32)
            .filter(|&f| mesh.is_face_alive(f))
            .collect(),
    };
    let report = mesh_quality_report(mesh, &owned_faces, &limits).map_err(|e| e.to_string())?;
    Ok(report.to_json())
}

// ---- Zero-dependency JSON helpers (shared by `query::validate_core`) -----------------------

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum JsonValue {
    Null,
    Bool(bool),
    Number(f64, String),
    String(String),
    Array(Vec<JsonValue>),
    Object(Vec<(String, JsonValue)>),
}

impl JsonValue {
    pub(crate) fn get(&self, key: &str) -> Option<&JsonValue> {
        match self {
            JsonValue::Object(entries) => {
                entries.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v)
            }
            _ => None,
        }
    }

    pub(crate) fn as_f64(&self) -> Option<f64> {
        match self {
            JsonValue::Number(v, _) => Some(*v),
            _ => None,
        }
    }

    pub(crate) fn as_bool(&self) -> Option<bool> {
        match self {
            JsonValue::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            JsonValue::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub(crate) fn to_raw_json(&self) -> String {
        match self {
            JsonValue::Null => "null".to_string(),
            JsonValue::Bool(b) => if *b { "true" } else { "false" }.to_string(),
            JsonValue::Number(v, raw) => {
                if v.is_finite() {
                    raw.clone()
                } else {
                    "null".to_string()
                }
            }
            JsonValue::String(s) => json_escape(s),
            JsonValue::Array(items) => {
                let parts: Vec<String> = items.iter().map(JsonValue::to_raw_json).collect();
                format!("[{}]", parts.join(","))
            }
            JsonValue::Object(entries) => {
                let parts: Vec<String> = entries
                    .iter()
                    .map(|(k, v)| format!("{}:{}", json_escape(k), v.to_raw_json()))
                    .collect();
                format!("{{{}}}", parts.join(","))
            }
        }
    }
}

pub(crate) fn fmt_f64(v: f64) -> String {
    if !v.is_finite() {
        return "null".to_string();
    }
    if v == 0.0 {
        return "0".to_string();
    }
    format!("{v}")
}

pub(crate) fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\n' | b'\r' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_value(&mut self) -> Result<JsonValue, String> {
        self.skip_ws();
        let Some(b) = self.peek() else {
            return Err("unexpected end of JSON input".to_string());
        };
        match b {
            b'{' => self.parse_object(),
            b'[' => self.parse_array(),
            b'"' => self.parse_string().map(JsonValue::String),
            b't' => self.parse_literal(b"true", JsonValue::Bool(true)),
            b'f' => self.parse_literal(b"false", JsonValue::Bool(false)),
            b'n' => self.parse_literal(b"null", JsonValue::Null),
            b'-' | b'0'..=b'9' => self.parse_number(),
            other => Err(format!(
                "unexpected byte '{}' at offset {}",
                other as char, self.pos
            )),
        }
    }

    fn parse_literal(&mut self, lit: &[u8], val: JsonValue) -> Result<JsonValue, String> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(val)
        } else {
            Err(format!("invalid JSON literal at offset {}", self.pos))
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.bytes.len() {
            return Err("truncated unicode escape".to_string());
        }
        let s = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
            .map_err(|_| "invalid unicode escape".to_string())?;
        self.pos += 4;
        u16::from_str_radix(s, 16).map_err(|_| format!("invalid hex escape '\\u{s}'"))
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.peek() != Some(b'"') {
            return Err(format!("expected '\"' at offset {}", self.pos));
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                let Some(&esc) = self.bytes.get(self.pos) else {
                    return Err("unterminated escape sequence".to_string());
                };
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if self.bytes[self.pos..].starts_with(b"\\u") {
                                self.pos += 2;
                                let low = self.parse_hex4()?;
                                if !(0xDC00..=0xDFFF).contains(&low) {
                                    return Err("invalid unicode surrogate pair".to_string());
                                }
                                let cp = 0x10000
                                    + (((code as u32) - 0xD800) << 10)
                                    + ((low as u32) - 0xDC00);
                                let ch = char::from_u32(cp)
                                    .ok_or_else(|| "invalid unicode code point".to_string())?;
                                out.push(ch);
                            } else {
                                return Err("unpaired high unicode surrogate".to_string());
                            }
                        } else {
                            let ch = char::from_u32(code as u32)
                                .ok_or_else(|| "invalid unicode code point".to_string())?;
                            out.push(ch);
                        }
                    }
                    other => return Err(format!("invalid escape '\\{}'", other as char)),
                }
            } else {
                let rest = std::str::from_utf8(&self.bytes[self.pos..])
                    .map_err(|_| "invalid UTF-8 in JSON string".to_string())?;
                let ch = rest.chars().next().unwrap();
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        Err("unterminated JSON string".to_string())
    }

    fn parse_number(&mut self) -> Result<JsonValue, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        let mut digits = 0usize;
        while let Some(b'0'..=b'9') = self.peek() {
            self.pos += 1;
            digits += 1;
        }
        if digits == 0 {
            return Err(format!("invalid JSON number at offset {start}"));
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            let mut frac = 0usize;
            while let Some(b'0'..=b'9') = self.peek() {
                self.pos += 1;
                frac += 1;
            }
            if frac == 0 {
                return Err(format!("invalid JSON fraction at offset {start}"));
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            let mut exp = 0usize;
            while let Some(b'0'..=b'9') = self.peek() {
                self.pos += 1;
                exp += 1;
            }
            if exp == 0 {
                return Err(format!("invalid JSON exponent at offset {start}"));
            }
        }
        let raw = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "invalid UTF-8 in JSON number".to_string())?;
        let val = raw
            .parse::<f64>()
            .map_err(|_| format!("invalid float '{raw}'"))?;
        Ok(JsonValue::Number(val, raw.to_string()))
    }

    fn parse_array(&mut self) -> Result<JsonValue, String> {
        self.pos += 1; // '['
        self.skip_ws();
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonValue::Array(items));
                }
                _ => return Err(format!("expected ',' or ']' at offset {}", self.pos)),
            }
        }
    }

    fn parse_object(&mut self) -> Result<JsonValue, String> {
        self.pos += 1; // '{'
        self.skip_ws();
        let mut entries = Vec::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonValue::Object(entries));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err(format!("expected ':' at offset {}", self.pos));
            }
            self.pos += 1;
            let val = self.parse_value()?;
            entries.push((key, val));
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonValue::Object(entries));
                }
                _ => return Err(format!("expected ',' or '}}' at offset {}", self.pos)),
            }
        }
    }
}

pub(crate) fn parse_json(input: &str) -> Result<JsonValue, String> {
    let mut parser = JsonParser::new(input);
    let val = parser.parse_value()?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err(format!("trailing characters at offset {}", parser.pos));
    }
    Ok(val)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::cleanup::triangulate_faces;
    use crate::ops::primitives::{append_box, append_sphere, Attribution};

    fn make_triangulated_grid(width: f64, height: f64, nx: usize, ny: usize) -> EditMesh {
        let mut m = EditMesh::new();
        let mut verts = Vec::with_capacity((nx + 1) * (ny + 1));
        for iy in 0..=ny {
            for ix in 0..=nx {
                let x = -0.5 * width + (ix as f64 / nx as f64) * width;
                let y = -0.5 * height + (iy as f64 / ny as f64) * height;
                verts.push(m.add_vertex(x, y, 0.0).unwrap());
            }
        }
        for iy in 0..ny {
            for ix in 0..nx {
                let v00 = verts[iy * (nx + 1) + ix];
                let v10 = verts[iy * (nx + 1) + ix + 1];
                let v11 = verts[(iy + 1) * (nx + 1) + ix + 1];
                let v01 = verts[(iy + 1) * (nx + 1) + ix];
                m.add_face(&[v00, v10, v11], 0).unwrap();
                m.add_face(&[v00, v11, v01], 0).unwrap();
            }
        }
        m
    }

    #[test]
    fn even_triangulated_grid_matches_ts_reference_exactly() {
        let m = make_triangulated_grid(1.0, 1.0, 10, 10);
        let faces = m.faces();
        let report = mesh_quality_report(&m, &faces, &ResolvedQualityLimits::default()).unwrap();
        assert!(report.failed.is_empty(), "failed: {:?}", report.failed);
        assert_eq!(report.triangles, 200);
        assert_eq!(report.ngons, 0);
        assert!((report.area - 1.0).abs() < 1e-9);
        assert!((report.density - 200.0).abs() < 1e-6);
        assert!((report.aspect.p50 - 2.0).abs() < 1e-9);
        assert!((report.min_angle.p10 - 45.0).abs() < 1e-6);
        assert!((report.size_ratio.max - 1.0).abs() < 1e-9);
        assert_eq!(report.valence.interior, 81);
        assert_eq!(report.valence.bad, 0.0);
        assert_eq!(report.valence.by_valence.get(&6), Some(&81));
        assert_eq!(report.valence.by_valence.len(), 1);
    }

    #[test]
    fn stretched_grid_reports_metrics_without_default_failures_and_checks_explicit_limits() {
        let m = make_triangulated_grid(10.0, 1.0, 10, 10);
        let faces = m.faces();
        // Without caller limits, a stretched strip reports measurements and zero failures.
        let unjudged = mesh_quality_report(&m, &faces, &ResolvedQualityLimits::default()).unwrap();
        assert!(unjudged.aspect.p90 > 6.0);
        assert!(unjudged.failed.is_empty());

        // With explicit caller limits, only the explicitly requested limits are checked.
        let explicit = ResolvedQualityLimits::from_partial(&QualityReportLimits {
            aspect_p50: Some(2.0),
            aspect_p90: Some(4.0),
            over6: Some(0.02),
            min_angle_p10: Some(20.0),
            ..QualityReportLimits::default()
        })
        .unwrap();
        let report = mesh_quality_report(&m, &faces, &explicit).unwrap();
        assert!(report.failed.contains(&"aspectP50"));
        assert!(report.failed.contains(&"aspectP90"));
        assert!(report.failed.contains(&"over6"));
        assert!(report.failed.contains(&"minAngleP10"));
    }

    #[test]
    fn triangulated_uv_sphere_reports_pole_valence_and_checks_explicit_bad_valence_limit() {
        let mut m = EditMesh::new();
        append_sphere(&mut m, 1.0, 16, 8, [0.0; 3], Attribution::default()).unwrap();
        let all = m.faces();
        triangulate_faces(&mut m, &all).unwrap();
        let faces = m.faces();
        let unjudged = mesh_quality_report(&m, &faces, &ResolvedQualityLimits::default()).unwrap();
        assert_eq!(unjudged.valence.by_valence.get(&16), Some(&2));
        assert!(unjudged.valence.bad > 0.01);
        assert!(unjudged.failed.is_empty());

        let explicit = ResolvedQualityLimits::from_partial(&QualityReportLimits {
            bad_valence: Some(0.01),
            ..QualityReportLimits::default()
        })
        .unwrap();
        let report = mesh_quality_report(&m, &faces, &explicit).unwrap();
        assert!(report.failed.contains(&"badValence"));
    }

    #[test]
    fn ngons_are_counted_and_skipped_and_bad_limits_rejected() {
        let mut m = EditMesh::new();
        append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        let json = mesh_quality_report_json(&m, None, "{}").unwrap();
        let parsed = parse_json(&json).unwrap();
        assert_eq!(parsed.get("ngons").and_then(JsonValue::as_f64), Some(6.0));
        assert_eq!(
            parsed.get("triangles").and_then(JsonValue::as_f64),
            Some(0.0)
        );
        let err = mesh_quality_report_json(&m, None, "{\"aspectP90\":-1}").unwrap_err();
        assert_eq!(err, "limits.aspectP90 is a finite number >= 0");
        let err_null = mesh_quality_report_json(&m, None, "{\"aspectP50\":null}").unwrap_err();
        assert_eq!(err_null, "limits.aspectP50 is a finite number >= 0");
    }

    #[test]
    fn non_finite_vertex_position_errors() {
        let mut m = EditMesh::new();
        let v0 = m.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = m.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = m.add_vertex(0.0, f64::NAN, 0.0).unwrap();
        m.add_face(&[v0, v1, v2], 0).unwrap();
        let err = mesh_quality_report_json(&m, None, "").unwrap_err();
        assert_eq!(err, "every measured vertex position is finite");
    }

    #[test]
    fn equilateral_triangle_has_exact_aspect_and_angle() {
        let mut m = EditMesh::new();
        let v0 = m.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = m.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = m.add_vertex(0.5, 3.0_f64.sqrt() * 0.5, 0.0).unwrap();
        let f = m.add_face(&[v0, v1, v2], 0).unwrap();
        let json = mesh_quality_report_json(&m, Some(&[f as u32]), "{}").unwrap();
        let parsed = parse_json(&json).unwrap();
        let aspect_p50 = parsed
            .get("aspect")
            .and_then(|a| a.get("p50"))
            .and_then(JsonValue::as_f64)
            .unwrap();
        let min_ang = parsed
            .get("minAngle")
            .and_then(|a| a.get("min"))
            .and_then(JsonValue::as_f64)
            .unwrap();
        assert!((aspect_p50 - 2.0 / 3.0_f64.sqrt()).abs() < 1e-12);
        assert!((min_ang - 60.0).abs() < 1e-9);
        assert!(parsed.get("flow").is_none());
    }
}
