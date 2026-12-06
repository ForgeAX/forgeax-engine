//! Shut-line gauge (`measure_shut_lines`) with exact semantic parity to
//! `packages/modeling/src/shut-lines.ts` and `model-validation.ts:validateShutLines`.
//!
//! Measures every seam of a dimensional technical specification (DTS) table between two panels
//! (face tags) along their outer edges: theoretical gap, visual gap, flush, parallelism,
//! symmetry, coverage, optional drawn panel breaks, and inter-part clearance rows.

use std::collections::{BTreeMap, BTreeSet};

use crate::mesh::bvh::TriSoupBvh;
use crate::mesh::geom::{add, dot, face_normal, length, normalize, scale, sub, Vec3};
use crate::mesh::{EditMesh, FACE_EDGE_ROUND};
use crate::ops::bevel_full::BevelError;

use super::interference::{nearest_point_distance, part_distance, PartGeometry, IDENTITY};
use super::quality_report::{fmt_f64, json_escape, parse_json, JsonValue};
use super::validate_core::{Severity, ValidationIssue};

/// Roles of faces a shell adds: its wall, never part of the panel's skin.
pub const SHELL_WALL_ROLES: [&str; 3] = ["inner", "rim", "flange"];

/// Least share of a line its counterpart must cover by default.
pub const LINE_COVERAGE: f64 = 0.98;

/// Default station spacing along outer edges, meters.
pub const DEFAULT_STEP: f64 = 0.01;
/// Default largest distance between the two panels' edges at a station, meters.
pub const DEFAULT_REACH: f64 = 0.012;
/// Default end exclusion length for parallelism and coverage, meters.
pub const DEFAULT_ENDS: f64 = 0.01;

/// Skin probes: every `SKIN_STEP` back from the edge, up to `SKIN_DEPTH`, meters.
const SKIN_STEP: f64 = 0.00025;
const SKIN_DEPTH: f64 = 0.01;
/// The skin line is fitted over the skin's last `SKIN_WINDOW` before the edge, meters.
const SKIN_WINDOW: f64 = 0.002;
/// A section leaves its skin line where it falls this far below it, meters.
const DEPART: f64 = 0.0001;
/// An edge wall whose normal is within 45 degrees of the skin normal is not a wall.
const WALL_SKIN_COSINE: f64 = std::f64::consts::FRAC_1_SQRT_2;
/// Largest distance between the physical and the theoretical edge, meters.
const EDGE_SHIFT: f64 = 0.003;

/// DTS quality zone: A visible upper/side panels, B bumpers/intakes/lamps/arch lips, C underside.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ShutLineZone {
    A,
    B,
    C,
}

impl ShutLineZone {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::A => "A",
            Self::B => "B",
            Self::C => "C",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "A" => Some(Self::A),
            "B" => Some(Self::B),
            "C" => Some(Self::C),
            _ => None,
        }
    }

    pub const fn limits(self) -> ShutLineLimits {
        match self {
            Self::A => DTS_ZONE_A,
            Self::B => DTS_ZONE_B,
            Self::C => DTS_ZONE_C,
        }
    }
}

/// Limits of a seam (meters): gap band, largest flush step, parallelism and symmetry deltas,
/// and the largest visual gap.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShutLineLimits {
    pub gap: [f64; 2],
    pub flush: f64,
    pub parallelism: f64,
    pub symmetry: f64,
    pub visual_gap: f64,
}

pub const DTS_ZONE_A: ShutLineLimits = ShutLineLimits {
    gap: [0.00325, 0.00375],
    flush: 0.0003,
    parallelism: 0.0003,
    symmetry: 0.0003,
    visual_gap: 0.00615,
};

pub const DTS_ZONE_B: ShutLineLimits = ShutLineLimits {
    gap: [0.0031, 0.0039],
    flush: 0.0005,
    parallelism: 0.0005,
    symmetry: 0.0005,
    visual_gap: 0.0069,
};

pub const DTS_ZONE_C: ShutLineLimits = ShutLineLimits {
    gap: [0.003, 0.004],
    flush: 0.001,
    parallelism: 0.001,
    symmetry: f64::INFINITY,
    visual_gap: 0.005,
};

/// Zone limits table matching `DTS_ZONES` in `shut-lines.ts`.
pub const DTS_ZONES: [(ShutLineZone, ShutLineLimits); 3] = [
    (ShutLineZone::A, DTS_ZONE_A),
    (ShutLineZone::B, DTS_ZONE_B),
    (ShutLineZone::C, DTS_ZONE_C),
];

/// Partial limits overrides (for tighter row limits or looser exception limits).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PartialShutLineLimits {
    pub gap: Option<[f64; 2]>,
    pub flush: Option<f64>,
    pub parallelism: Option<f64>,
    pub symmetry: Option<f64>,
    pub visual_gap: Option<f64>,
    /// Unrecognized keys when parsed from JSON (preserved for exact TS error reporting).
    pub unknown_keys: Vec<String>,
    /// Set when `gap` was supplied with a non-2-tuple shape in JSON.
    pub invalid_gap: bool,
}

impl PartialShutLineLimits {
    pub fn is_empty(&self) -> bool {
        self.gap.is_none()
            && self.flush.is_none()
            && self.parallelism.is_none()
            && self.symmetry.is_none()
            && self.visual_gap.is_none()
            && self.unknown_keys.is_empty()
            && !self.invalid_gap
    }
}

/// Looser bounds accepted for a row, with reason and ISO date (`yyyy-mm-dd`).
#[derive(Debug, Clone, PartialEq)]
pub struct ShutLineException {
    pub limits: PartialShutLineLimits,
    pub reason: String,
    pub date: String,
}

/// Reference to a drawn panel break curve.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DtsBreakRef {
    pub drawing: String,
    pub item: String,
}

/// Clearance requirement (minimum distance between two parts, meters).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DtsClearance {
    pub min: f64,
}

/// One DTS row: a seam or clearance between two panels named by their face tags.
#[derive(Debug, Clone)]
pub struct DtsRow {
    pub id: String,
    pub parts: [String; 2],
    pub zone: Option<ShutLineZone>,
    pub limits: Option<PartialShutLineLimits>,
    pub mirror: Option<String>,
    pub break_ref: Option<DtsBreakRef>,
    pub exception: Option<ShutLineException>,
    pub clearance: Option<DtsClearance>,
}

/// Options for `measure_shut_lines`.
#[derive(Debug, Clone, Default)]
pub struct ShutLineOptions {
    pub table: Vec<DtsRow>,
    pub step: Option<f64>,
    pub reach: Option<f64>,
    pub ends: Option<f64>,
}

/// Orthonormal drawing view frame (projection onto `right` and `up`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ViewFrame {
    pub origin: Vec3,
    pub right: Vec3,
    pub up: Vec3,
    pub forward: Vec3,
}

/// Pre-resolved drawing `break` curve attached to a DTS row.
#[derive(Debug, Clone)]
pub struct PreResolvedBreak {
    /// DTS row id this break corresponds to (`DtsRow.id`).
    pub id: String,
    pub view_frame: ViewFrame,
    pub polyline_2d: Vec<[f64; 2]>,
    pub inset: f64,
    pub tolerance: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ShutLineCheck {
    Unmeasured,
    Clearance,
    Gap,
    Flush,
    Parallelism,
    Symmetry,
    Break,
    Coverage,
    VisualGap,
}

impl ShutLineCheck {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unmeasured => "unmeasured",
            Self::Clearance => "clearance",
            Self::Gap => "gap",
            Self::Flush => "flush",
            Self::Parallelism => "parallelism",
            Self::Symmetry => "symmetry",
            Self::Break => "break",
            Self::Coverage => "coverage",
            Self::VisualGap => "visual-gap",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ShutLineStatus {
    Pass,
    Fail,
    Excepted,
    Unmeasured,
}

impl ShutLineStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pass => "pass",
            Self::Fail => "fail",
            Self::Excepted => "excepted",
            Self::Unmeasured => "unmeasured",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShutLineStats {
    pub min: f64,
    pub max: f64,
    pub mean: f64,
    pub p10: f64,
    pub median: f64,
    pub p90: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShutLineUncovered {
    pub from: Vec3,
    pub to: Vec3,
    pub length: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShutLineWorst {
    pub at: Vec3,
    pub gap: f64,
    pub flush: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShutLineBreakResult {
    pub max: f64,
    pub back: f64,
    pub coverage: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShutLineClearanceResult {
    pub min: f64,
    pub distance: f64,
    pub at: Vec3,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ShutLineCounts {
    pub pass: usize,
    pub fail: usize,
    pub excepted: usize,
    pub unmeasured: usize,
}

#[derive(Debug, Clone)]
pub struct ShutLineRow {
    pub id: String,
    pub parts: [String; 2],
    pub zone: ShutLineZone,
    pub limits: ShutLineLimits,
    pub samples: usize,
    pub skipped: usize,
    pub coverage: f64,
    pub declared_length: Option<f64>,
    pub measured_length: Option<f64>,
    pub uncovered: Option<Vec<ShutLineUncovered>>,
    pub gap: Option<ShutLineStats>,
    pub visual_gap: Option<ShutLineStats>,
    pub flush: Option<f64>,
    pub parallelism: Option<f64>,
    pub symmetry_delta: Option<f64>,
    pub worst: Option<ShutLineWorst>,
    pub break_result: Option<ShutLineBreakResult>,
    pub failures: Vec<ShutLineCheck>,
    pub excepted: Vec<ShutLineCheck>,
    pub exception: Option<ShutLineException>,
    pub clearance: Option<ShutLineClearanceResult>,
    pub status: ShutLineStatus,
    /// Measured 3D seam center-line points (`station.mid` in station order) for TS break comparison.
    pub seam_points: Vec<Vec3>,
}

#[derive(Debug, Clone)]
pub struct ShutLineReport {
    pub rows: Vec<ShutLineRow>,
    pub pass: bool,
    pub counts: ShutLineCounts,
}

/// The checks a partial limits set bounds, in exact `LIMIT_CHECK` order.
pub fn shut_line_checks(limits: &PartialShutLineLimits) -> Vec<ShutLineCheck> {
    let mut out = Vec::new();
    if limits.gap.is_some() {
        out.push(ShutLineCheck::Gap);
    }
    if limits.flush.is_some() {
        out.push(ShutLineCheck::Flush);
    }
    if limits.parallelism.is_some() {
        out.push(ShutLineCheck::Parallelism);
    }
    if limits.symmetry.is_some() {
        out.push(ShutLineCheck::Symmetry);
    }
    if limits.visual_gap.is_some() {
        out.push(ShutLineCheck::VisualGap);
    }
    out
}

/// Map a `ShutLineReport` to `shut-line` validation issues matching `model-validation.ts:validateShutLines`.
pub fn shut_line_issues(report: &ShutLineReport) -> Vec<ValidationIssue> {
    let mut issues = Vec::new();
    for row in &report.rows {
        if row.status == ShutLineStatus::Fail || row.status == ShutLineStatus::Unmeasured {
            issues.push(ValidationIssue {
                code: "shut-line",
                severity: Severity::Error,
                detail_json: row.to_json_inner(None, false),
            });
        }
        if row.status == ShutLineStatus::Excepted {
            issues.push(ValidationIssue {
                code: "shut-line",
                severity: Severity::Warn,
                detail_json: row.to_json_inner(Some("excepted"), false),
            });
        }
        if let Some(exc) = &row.exception {
            if row.status != ShutLineStatus::Unmeasured {
                let unused: Vec<ShutLineCheck> = shut_line_checks(&exc.limits)
                    .into_iter()
                    .filter(|c| !row.excepted.contains(c) && !row.failures.contains(c))
                    .collect();
                if !unused.is_empty() {
                    let unused_json: Vec<String> =
                        unused.iter().map(|c| json_escape(c.as_str())).collect();
                    let detail = format!(
                        "{{\"check\":\"exception-unused\",\"id\":{},\"unused\":[{}],\"exception\":{}}}",
                        json_escape(&row.id),
                        unused_json.join(","),
                        fmt_exception(exc),
                    );
                    issues.push(ValidationIssue {
                        code: "shut-line",
                        severity: Severity::Warn,
                        detail_json: detail,
                    });
                }
            }
        }
    }
    issues
}

// ---- Geometry / Math Helpers --------------------------------------------------------------

#[inline]
fn add_scaled(a: Vec3, b: Vec3, s: f64) -> Vec3 {
    if s == 1.0 {
        add(a, b)
    } else {
        add(a, scale(b, s))
    }
}

#[inline]
fn js_sign(x: f64) -> f64 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        0.0
    }
}

#[inline]
fn js_round_positive(x: f64) -> f64 {
    (x + 0.5).floor()
}

#[inline]
fn hypot2(dx: f64, dy: f64) -> f64 {
    (dx * dx + dy * dy).sqrt()
}

fn invalid(expected: impl Into<String>, detail_json: String) -> BevelError {
    BevelError {
        code: "model-invalid-argument",
        message: expected.into(),
        detail_json,
        hint: None,
    }
}

// ---- Validation of DTS Table --------------------------------------------------------------

fn is_iso_date(date: &str) -> bool {
    let bytes = date.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let parse_digits = |slice: &[u8]| -> Option<u32> {
        let mut val = 0u32;
        for &b in slice {
            if !b.is_ascii_digit() {
                return None;
            }
            val = val * 10 + (b - b'0') as u32;
        }
        Some(val)
    };
    let (Some(y), Some(mo), Some(d)) = (
        parse_digits(&bytes[0..4]),
        parse_digits(&bytes[5..7]),
        parse_digits(&bytes[8..10]),
    ) else {
        return false;
    };
    if mo < 1 || mo > 12 {
        return false;
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let days = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ][(mo - 1) as usize];
    d >= 1 && d <= days
}

fn validate_row_limits(row: &DtsRow, zone: ShutLineZone) -> Result<ShutLineLimits, BevelError> {
    let zone_limits = zone.limits();
    let Some(given) = &row.limits else {
        return Ok(zone_limits);
    };
    let bad = |expected: &str| {
        let detail = format!(
            "{{\"id\":{},\"zone\":{},\"limits\":{},\"zoneLimits\":{}}}",
            json_escape(&row.id),
            json_escape(zone.as_str()),
            fmt_partial_limits(given),
            fmt_limits(&zone_limits),
        );
        Err(invalid(expected, detail))
    };
    if !given.unknown_keys.is_empty() {
        return bad("limits names only gap, flush, parallelism, symmetry and visualGap");
    }
    if given.invalid_gap {
        return bad("limits.gap is a finite band [lo, hi], lo <= hi, inside the zone's band");
    }
    if let Some([lo, hi]) = given.gap {
        if !(lo.is_finite()
            && hi.is_finite()
            && zone_limits.gap[0] <= lo
            && lo <= hi
            && hi <= zone_limits.gap[1])
        {
            return bad("limits.gap is a finite band [lo, hi], lo <= hi, inside the zone's band");
        }
    }
    let scalars: [(&str, Option<f64>, f64); 4] = [
        ("flush", given.flush, zone_limits.flush),
        ("parallelism", given.parallelism, zone_limits.parallelism),
        ("symmetry", given.symmetry, zone_limits.symmetry),
        ("visualGap", given.visual_gap, zone_limits.visual_gap),
    ];
    for (key, value, zmax) in scalars {
        if let Some(v) = value {
            if !(v.is_finite() && v >= 0.0 && v <= zmax) {
                return bad(&format!(
                    "limits.{key} is a finite number of meters >= 0, at most the zone's"
                ));
            }
        }
    }
    Ok(ShutLineLimits {
        gap: given.gap.unwrap_or(zone_limits.gap),
        flush: given.flush.unwrap_or(zone_limits.flush),
        parallelism: given.parallelism.unwrap_or(zone_limits.parallelism),
        symmetry: given.symmetry.unwrap_or(zone_limits.symmetry),
        visual_gap: given.visual_gap.unwrap_or(zone_limits.visual_gap),
    })
}

fn validate_row_exception<'a>(
    row: &'a DtsRow,
    limits: &ShutLineLimits,
) -> Result<Option<&'a ShutLineException>, BevelError> {
    let Some(exception) = &row.exception else {
        return Ok(None);
    };
    let bad = |expected: &str| {
        let detail = format!(
            "{{\"id\":{},\"exception\":{},\"limits\":{}}}",
            json_escape(&row.id),
            fmt_exception(exception),
            fmt_limits(limits),
        );
        Err(invalid(expected, detail))
    };
    let given = &exception.limits;
    if given.is_empty() {
        return bad("exception.limits names at least one limit");
    }
    if !given.unknown_keys.is_empty() {
        return bad(
            "exception.limits names only gap, flush, parallelism, symmetry and visualGap (coverage, unmeasured and break cannot be excepted)",
        );
    }
    if given.invalid_gap {
        return bad("exception.limits.gap is a finite band [lo, hi] strictly containing the row band");
    }
    if let Some([lo, hi]) = given.gap {
        if !(lo.is_finite()
            && hi.is_finite()
            && lo <= limits.gap[0]
            && hi >= limits.gap[1]
            && (lo < limits.gap[0] || hi > limits.gap[1]))
        {
            return bad(
                "exception.limits.gap is a finite band [lo, hi] strictly containing the row band",
            );
        }
    }
    let scalars: [(&str, Option<f64>, f64); 4] = [
        ("flush", given.flush, limits.flush),
        ("parallelism", given.parallelism, limits.parallelism),
        ("symmetry", given.symmetry, limits.symmetry),
        ("visualGap", given.visual_gap, limits.visual_gap),
    ];
    for (key, value, row_limit) in scalars {
        if let Some(v) = value {
            if !(v.is_finite() && v > row_limit) {
                return bad(&format!(
                    "exception.limits.{key} is a finite number of meters above the row's limit"
                ));
            }
        }
    }
    if exception.reason.trim().is_empty() {
        return bad("exception.reason is a non-empty string");
    }
    if !is_iso_date(&exception.date) {
        return bad("exception.date is an ISO date (yyyy-mm-dd)");
    }
    Ok(Some(exception))
}

// ---- 2D Line Comparison (matching contour.ts:compareLines) --------------------------------

fn distance_to_segment_2d(p: [f64; 2], a: [f64; 2], b: [f64; 2]) -> f64 {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let len2 = dx * dx + dy * dy;
    let t = if len2 == 0.0 {
        0.0
    } else {
        (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2).clamp(0.0, 1.0)
    };
    hypot2(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))
}

fn span_distance_2d(p: [f64; 2], line: &[[f64; 2]]) -> (f64, bool) {
    let mut pts: Vec<[f64; 2]> = Vec::with_capacity(line.len());
    for (i, &q) in line.iter().enumerate() {
        if i == 0 || q[0] != line[i - 1][0] || q[1] != line[i - 1][1] {
            pts.push(q);
        }
    }
    if pts.is_empty() {
        return (f64::INFINITY, false);
    }
    if pts.len() == 1 {
        return (hypot2(p[0] - pts[0][0], p[1] - pts[0][1]), false);
    }
    let mut distance = f64::INFINITY;
    let mut inside = false;
    for i in 1..pts.len() {
        let a = pts[i - 1];
        let b = pts[i];
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let raw = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy);
        let d = distance_to_segment_2d(p, a, b);
        if d < distance {
            distance = d;
            inside = !((i == 1 && raw < 0.0) || (i == pts.len() - 1 && raw > 1.0));
        }
    }
    (distance, inside)
}

fn span_deviation_2d(samples: &[[f64; 2]], line: &[[f64; 2]], reach: f64) -> f64 {
    let mut worst = 0.0_f64;
    for &p in samples {
        let (distance, inside) = span_distance_2d(p, line);
        if inside && distance <= reach && distance > worst {
            worst = distance;
        }
    }
    worst
}

fn resample_line_2d(line: &[[f64; 2]], step: f64) -> Vec<[f64; 2]> {
    if line.is_empty() {
        return Vec::new();
    }
    let mut out = vec![line[0]];
    for i in 1..line.len() {
        let a = line[i - 1];
        let b = line[i];
        let n = (hypot2(b[0] - a[0], b[1] - a[1]) / step).ceil().max(1.0) as usize;
        let nf = n as f64;
        for k in 1..=n {
            let kf = k as f64;
            out.push([
                a[0] + ((b[0] - a[0]) * kf) / nf,
                a[1] + ((b[1] - a[1]) * kf) / nf,
            ]);
        }
    }
    out
}

fn trim_ends_2d(line: &[[f64; 2]], inset: f64) -> Vec<[f64; 2]> {
    if inset <= 0.0 {
        return line.to_vec();
    }
    let mut at = Vec::with_capacity(line.len());
    at.push(0.0_f64);
    for i in 1..line.len() {
        let a = line[i - 1];
        let b = line[i];
        at.push(at[i - 1] + hypot2(b[0] - a[0], b[1] - a[1]));
    }
    let total = at.last().copied().unwrap_or(0.0);
    line.iter()
        .enumerate()
        .filter_map(|(i, &p)| {
            if at[i] >= inset && at[i] <= total - inset {
                Some(p)
            } else {
                None
            }
        })
        .collect()
}

fn compare_lines_2d(
    drawn: &[[f64; 2]],
    counterpart: &[[f64; 2]],
    reach: f64,
    inset: f64,
) -> ShutLineBreakResult {
    let line = trim_ends_2d(&resample_line_2d(drawn, 0.01), inset);
    let mut total = 0.0_f64;
    let mut covered = 0.0_f64;
    for i in 1..line.len() {
        let a = line[i - 1];
        let b = line[i];
        let seg_len = hypot2(b[0] - a[0], b[1] - a[1]);
        total += seg_len;
        let (distance, inside) = span_distance_2d([(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5], counterpart);
        if inside && distance <= reach {
            covered += seg_len;
        }
    }
    ShutLineBreakResult {
        max: span_deviation_2d(&line, counterpart, reach),
        back: span_deviation_2d(counterpart, &line, reach),
        coverage: if total > 0.0 { covered / total } else { 0.0 },
    }
}

/// 2D points ordered along their principal direction (exact arithmetic power iteration).
fn along_line(points: &[[f64; 2]]) -> Vec<[f64; 2]> {
    let n = points.len().max(1) as f64;
    let cx = points.iter().map(|p| p[0]).sum::<f64>() / n;
    let cy = points.iter().map(|p| p[1]).sum::<f64>() / n;
    let (mut sxx, mut sxy, mut syy) = (0.0, 0.0, 0.0);
    for p in points {
        let dx = p[0] - cx;
        let dy = p[1] - cy;
        sxx += dx * dx;
        sxy += dx * dy;
        syy += dy * dy;
    }
    let (mut ux, mut uy) = if sxx >= syy { (1.0, 0.0) } else { (0.0, 1.0) };
    for _ in 0..32 {
        let nx = sxx * ux + sxy * uy;
        let ny = sxy * ux + syy * uy;
        let l = (nx * nx + ny * ny).sqrt();
        if l == 0.0 {
            break;
        }
        ux = nx / l;
        uy = ny / l;
    }
    let mut sorted = points.to_vec();
    sorted.sort_by(|a, b| ((a[0] - b[0]) * ux + (a[1] - b[1]) * uy).total_cmp(&0.0));
    sorted
}

// ---- Section Geometry Helpers -------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct OuterEdge {
    part: usize,
    va: i32,
    vb: i32,
    a: Vec3,
    b: Vec3,
    /// Outward skin normal (component along wall removed).
    n: Vec3,
    /// Edge wall normal (zero vector for an open skin edge).
    wall: Vec3,
}

#[derive(Debug, Clone, Copy)]
struct ChainSegment {
    edge_idx: usize,
    from: Vec3,
    to: Vec3,
}

#[derive(Debug, Clone)]
struct EdgeChain {
    segments: Vec<ChainSegment>,
    closed: bool,
}

/// Walk a panel's outer edges vertex to vertex (matching JS `Map` insertion order).
fn chains_of(edges: &[OuterEdge], part_edge_indices: &[usize]) -> Vec<EdgeChain> {
    let mut vert_order: Vec<i32> = Vec::new();
    let mut at: BTreeMap<i32, Vec<usize>> = BTreeMap::new();
    for (local_i, &edge_idx) in part_edge_indices.iter().enumerate() {
        let e = edges[edge_idx];
        for v in [e.va, e.vb] {
            match at.get_mut(&v) {
                Some(list) => list.push(local_i),
                None => {
                    vert_order.push(v);
                    at.insert(v, vec![local_i]);
                }
            }
        }
    }
    let mut used = vec![false; part_edge_indices.len()];
    let walk = |first: usize, start: i32, used: &mut [bool]| -> EdgeChain {
        let mut segments = Vec::new();
        let mut i = first;
        let mut v = start;
        loop {
            used[i] = true;
            let edge_idx = part_edge_indices[i];
            let e = edges[edge_idx];
            let forward = e.va == v;
            segments.push(ChainSegment {
                edge_idx,
                from: if forward { e.a } else { e.b },
                to: if forward { e.b } else { e.a },
            });
            v = if forward { e.vb } else { e.va };
            let next = &at[&v];
            if next.len() != 2 {
                return EdgeChain {
                    segments,
                    closed: false,
                };
            }
            let Some(&j) = next.iter().find(|&&k| !used[k]) else {
                return EdgeChain {
                    segments,
                    closed: v == start,
                };
            };
            i = j;
        }
    };
    let mut out = Vec::new();
    for &v in &vert_order {
        let list = &at[&v];
        if list.len() != 2 {
            for &i in list {
                if !used[i] {
                    out.push(walk(i, v, &mut used));
                }
            }
        }
    }
    for (local_i, &edge_idx) in part_edge_indices.iter().enumerate() {
        if !used[local_i] {
            out.push(walk(local_i, edges[edge_idx].va, &mut used));
        }
    }
    out
}

fn bisector_split(ua: f64, ha: f64, sa: f64, ub: f64, hb: f64, sb: f64) -> (f64, f64) {
    let ra = (1.0 + sa * sa).sqrt();
    let rb = (1.0 + sb * sb).sqrt();
    let mu = -sa / ra - sb / rb;
    let mh = 1.0 / ra + 1.0 / rb;
    let m = (mu * mu + mh * mh).sqrt();
    let du = ub - ua;
    let dh = hb - ha;
    ((du * mh - dh * mu) / m, (du * mu + dh * mh).abs() / m)
}

#[derive(Debug, Clone, Copy)]
struct SkinLine {
    h0: f64,
    u0: f64,
    slope: f64,
    start: f64,
}

impl SkinLine {
    #[inline]
    fn at(&self, u: f64) -> f64 {
        self.h0 + self.slope * (u - self.u0)
    }
}

/// Value and slope at `t = 0` of least-squares quadratic (or linear with < 3 points / degenerate).
fn tangent_fit(ts: &[f64], hs: &[f64]) -> Option<(f64, f64)> {
    let (mut s0, mut s1, mut s2, mut s3, mut s4) = (0.0, 0.0, 0.0, 0.0, 0.0);
    let (mut r0, mut r1, mut r2) = (0.0, 0.0, 0.0);
    for i in 0..ts.len() {
        let t = ts[i];
        let h = hs[i];
        let t2 = t * t;
        s0 += 1.0;
        s1 += t;
        s2 += t2;
        s3 += t2 * t;
        s4 += t2 * t2;
        r0 += h;
        r1 += h * t;
        r2 += h * t2;
    }
    let det2 = s0 * s2 - s1 * s1;
    if !(det2 > 1e-12 * s0 * s0) {
        return None;
    }
    let linear = ((r0 * s2 - r1 * s1) / det2, (s0 * r1 - s1 * r0) / det2);
    if ts.len() < 3 {
        return Some(linear);
    }
    let det3 = |a: f64,
                b: f64,
                c: f64,
                d: f64,
                e: f64,
                f: f64,
                g: f64,
                hh: f64,
                k: f64|
     -> f64 { a * (e * k - f * hh) - b * (d * k - f * g) + c * (d * hh - e * g) };
    let det = det3(s0, s1, s2, s1, s2, s3, s2, s3, s4);
    if !(det.abs() > 1e-9 * s0 * s0 * s0) {
        return Some(linear);
    }
    Some((
        det3(r0, s1, s2, r1, s2, s3, r2, s3, s4) / det,
        det3(s0, r0, s2, s1, r1, s3, s2, r2, s4) / det,
    ))
}

#[inline]
fn closest_on_edge(p: Vec3, e: &OuterEdge) -> (Vec3, f64) {
    let ab = sub(e.b, e.a);
    let u = (dot(sub(p, e.a), ab) / dot(ab, ab)).clamp(0.0, 1.0);
    let q = add_scaled(e.a, ab, u);
    (q, length(sub(q, p)))
}

struct PartSkin {
    bvh: TriSoupBvh,
    faces: Vec<i32>,
}

#[derive(Debug, Clone, Copy)]
struct MeasuredStation {
    p: Vec3,
    mid: Vec3,
    gap: f64,
    visual: f64,
    flush: f64,
    end: bool,
}

#[derive(Debug, Clone, Copy)]
enum MeasureOutcome {
    Measured {
        p: Vec3,
        mid: Vec3,
        gap: f64,
        visual: f64,
        flush: f64,
    },
    Far,
    Beside,
    Skipped,
}

#[derive(Debug, Clone, Copy)]
enum SampledOutcome {
    Measured {
        p: Vec3,
        mid: Vec3,
        gap: f64,
        visual: f64,
        flush: f64,
    },
    Far,
    Skipped,
}

struct SampledStation {
    s: f64,
    p: Vec3,
    seg: usize,
    mid: bool,
    facing: bool,
    r: SampledOutcome,
}

struct RowMeasurement {
    stations: Vec<MeasuredStation>,
    counted: usize,
    skipped: usize,
    declared: f64,
    uncovered: Vec<ShutLineUncovered>,
}

fn compute_stats(values: &[f64]) -> ShutLineStats {
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let at = |q: f64| -> f64 {
        let idx = ((q * sorted.len() as f64).floor() as usize).min(sorted.len() - 1);
        sorted[idx]
    };
    let mean = values.iter().sum::<f64>() / (values.len() as f64);
    ShutLineStats {
        min: sorted[0],
        max: sorted[sorted.len() - 1],
        mean,
        p10: at(0.1),
        median: at(0.5),
        p90: at(0.9),
    }
}

fn measure_clearance_row(
    mesh: &EditMesh,
    row: &DtsRow,
    min: f64,
    reach: f64,
    limits: ShutLineLimits,
) -> ShutLineRow {
    let all_faces = mesh.faces();
    let geometry: Vec<PartGeometry> = row
        .parts
        .iter()
        .map(|tag| {
            let t = mesh.find_tag_index(tag);
            let faces: Vec<i32> = if t < 0 {
                Vec::new()
            } else {
                all_faces
                    .iter()
                    .copied()
                    .filter(|&f| mesh.has_tag(f, t))
                    .collect()
            };
            PartGeometry::from_mesh_faces(mesh, tag.as_str(), &faces, false)
        })
        .collect();
    let zone = row.zone.unwrap_or(ShutLineZone::A);
    let dist_opt = if geometry.iter().any(|g| g.faces.is_empty()) {
        None
    } else {
        part_distance(
            &geometry[0],
            &IDENTITY,
            &geometry[1],
            &IDENTITY,
            reach.max(2.0 * min),
        )
        .map(|r| r.distance)
    };
    let Some(distance) = dist_opt.filter(|d| d.is_finite()) else {
        return ShutLineRow {
            id: row.id.clone(),
            parts: row.parts.clone(),
            zone,
            limits,
            samples: 0,
            skipped: 0,
            coverage: 0.0,
            declared_length: None,
            measured_length: None,
            uncovered: None,
            gap: None,
            visual_gap: None,
            flush: None,
            parallelism: None,
            symmetry_delta: None,
            worst: None,
            break_result: None,
            failures: vec![ShutLineCheck::Unmeasured],
            excepted: Vec::new(),
            exception: None,
            clearance: None,
            status: ShutLineStatus::Unmeasured,
            seam_points: Vec::new(),
        };
    };
    let mut at = [0.0; 3];
    let mut best = f64::INFINITY;
    for k in 0..2 {
        let g = &geometry[k];
        let other = &geometry[1 - k];
        for chunk in g.points.chunks_exact(3) {
            let p = [chunk[0], chunk[1], chunk[2]];
            let d = nearest_point_distance(other, p);
            if d < best {
                best = d;
                at = p;
            }
        }
    }
    let failures = if distance < min {
        vec![ShutLineCheck::Clearance]
    } else {
        Vec::new()
    };
    let status = if !failures.is_empty() {
        ShutLineStatus::Fail
    } else {
        ShutLineStatus::Pass
    };
    ShutLineRow {
        id: row.id.clone(),
        parts: row.parts.clone(),
        zone,
        limits,
        samples: geometry[0].points.len() / 3 + geometry[1].points.len() / 3,
        skipped: 0,
        coverage: 1.0,
        declared_length: None,
        measured_length: None,
        uncovered: None,
        gap: None,
        visual_gap: None,
        flush: None,
        parallelism: None,
        symmetry_delta: None,
        worst: None,
        break_result: None,
        failures,
        excepted: Vec::new(),
        exception: None,
        clearance: Some(ShutLineClearanceResult { min, distance, at }),
        status,
        seam_points: Vec::new(),
    }
}

/// Measure all DTS rows in `options` on `mesh`, with optional pre-resolved drawing `break` curves.
pub fn measure_shut_lines(
    mesh: &EditMesh,
    options: &ShutLineOptions,
    drawing_breaks: &[PreResolvedBreak],
) -> Result<ShutLineReport, BevelError> {
    let table = &options.table;
    if table.is_empty() {
        return Err(invalid("a seam table has at least one row", "{}".to_string()));
    }

    // 1. Validate pre-resolved drawing break references.
    let mut breaks_by_row: BTreeMap<&str, &PreResolvedBreak> = BTreeMap::new();
    for row in table {
        let Some(brk) = &row.break_ref else {
            continue;
        };
        let Some(resolved) = drawing_breaks.iter().find(|b| b.id == row.id) else {
            let detail = format!(
                "{{\"row\":{},\"break\":{{\"drawing\":{},\"item\":{}}}}}",
                json_escape(&row.id),
                json_escape(&brk.drawing),
                json_escape(&brk.item),
            );
            return Err(invalid(
                "a row break names a break curve of an attached drawing",
                detail,
            ));
        };
        breaks_by_row.insert(row.id.as_str(), resolved);
    }

    // 2. Validate scalar options.
    let step = options.step.unwrap_or(DEFAULT_STEP);
    let reach = options.reach.unwrap_or(DEFAULT_REACH);
    let ends = options.ends.unwrap_or(DEFAULT_ENDS);
    for (name, value) in [("step", step), ("reach", reach)] {
        if !(value.is_finite() && value > 0.0) {
            return Err(invalid(
                format!("{name} is a positive number of meters"),
                format!("{{\"{name}\":{}}}", fmt_f64(value)),
            ));
        }
    }
    if !(ends.is_finite() && ends >= 0.0) {
        return Err(invalid(
            "ends is a number of meters >= 0",
            format!("{{\"ends\":{}}}", fmt_f64(ends)),
        ));
    }

    // 3. Validate rows, limits, exceptions, and collect part tag ids.
    let mut ids: BTreeSet<&str> = BTreeSet::new();
    let mut parts: Vec<String> = Vec::new();
    let mut part_index: BTreeMap<String, usize> = BTreeMap::new();
    let mut tag_ids: Vec<i32> = Vec::new();
    let mut limits_of: Vec<ShutLineLimits> = Vec::with_capacity(table.len());
    let mut exception_of: Vec<Option<&ShutLineException>> = Vec::with_capacity(table.len());

    for row in table {
        if row.id.is_empty() || !ids.insert(row.id.as_str()) {
            return Err(invalid(
                "every seam row has a unique non-empty id",
                format!("{{\"id\":{}}}", json_escape(&row.id)),
            ));
        }
        if row.parts[0] == row.parts[1] {
            return Err(invalid(
                "a seam row names two different parts (face tags)",
                format!("{{\"id\":{}}}", json_escape(&row.id)),
            ));
        }
        if let Some(clearance) = row.clearance {
            if !(clearance.min.is_finite() && clearance.min > 0.0) {
                return Err(invalid(
                    "clearance.min is a positive number of meters",
                    format!("{{\"id\":{}}}", json_escape(&row.id)),
                ));
            }
            if row.limits.is_some() || row.exception.is_some() || row.mirror.is_some() {
                return Err(invalid(
                    "a clearance row takes no limits, exception or mirror (no gap band)",
                    format!("{{\"id\":{}}}", json_escape(&row.id)),
                ));
            }
        }
        let zone = row.zone.unwrap_or(ShutLineZone::A);
        let limits = validate_row_limits(row, zone)?;
        let exception = validate_row_exception(row, &limits)?;
        limits_of.push(limits);
        exception_of.push(exception);
        for tag in &row.parts {
            if !part_index.contains_key(tag) {
                let idx = parts.len();
                part_index.insert(tag.clone(), idx);
                parts.push(tag.clone());
                tag_ids.push(mesh.find_tag_index(tag));
            }
        }
    }

    // 4. Validate mirror symmetry references.
    for row in table {
        let Some(mirror) = &row.mirror else {
            continue;
        };
        let twin = table.iter().find(|r| &r.id == mirror);
        let ok_mirror = mirror != &row.id
            && twin
                .and_then(|t| t.mirror.as_deref())
                .is_some_and(|tm| tm == row.id.as_str());
        if !ok_mirror {
            let detail = match twin {
                None => format!(
                    "{{\"id\":{},\"mirror\":{}}}",
                    json_escape(&row.id),
                    json_escape(mirror),
                ),
                Some(t) => format!(
                    "{{\"id\":{},\"mirror\":{},\"twinMirror\":{}}}",
                    json_escape(&row.id),
                    json_escape(mirror),
                    match &t.mirror {
                        Some(m) => json_escape(m),
                        None => "null".to_string(),
                    }
                ),
            };
            return Err(invalid(
                "mirror names another row of the table, which names this row back",
                detail,
            ));
        }
    }

    // 5. Partition faces into parts & check no row's two parts share a face.
    let wall_roles: BTreeSet<i32> = mesh
        .role_names
        .iter()
        .enumerate()
        .filter_map(|(i, name)| {
            if SHELL_WALL_ROLES.contains(&name.as_str()) {
                Some(i as i32)
            } else {
                None
            }
        })
        .collect();
    let mut parts_of: BTreeMap<i32, Vec<usize>> = BTreeMap::new();
    for f in mesh.faces() {
        let mut ks = Vec::new();
        for (k, &tid) in tag_ids.iter().enumerate() {
            if tid >= 0 && mesh.has_tag(f, tid) {
                ks.push(k);
            }
        }
        if !ks.is_empty() {
            parts_of.insert(f, ks);
        }
    }
    for row in table {
        let a = part_index[&row.parts[0]];
        let b = part_index[&row.parts[1]];
        for (&f, ks) in &parts_of {
            if ks.contains(&a) && ks.contains(&b) {
                let detail = format!(
                    "{{\"id\":{},\"parts\":[{},{}],\"face\":{f}}}",
                    json_escape(&row.id),
                    json_escape(&row.parts[0]),
                    json_escape(&row.parts[1]),
                );
                return Err(invalid("a seam row's two parts share no face", detail));
            }
        }
    }

    let is_wall = |f: i32| wall_roles.contains(&mesh.f_role[f as usize]);
    let is_treatment = |f: i32| (mesh.f_flags[f as usize] & FACE_EDGE_ROUND) != 0;
    let in_part = |f: i32, k: usize| -> bool {
        f >= 0 && parts_of.get(&f).is_some_and(|ks| ks.contains(&k))
    };

    // 6. Build skin BVH per part (fan-triangulated skin faces, rounds included, walls excluded).
    let skins: Vec<PartSkin> = (0..parts.len())
        .map(|k| {
            let mut positions: Vec<f64> = Vec::new();
            let mut indices: Vec<u32> = Vec::new();
            let mut faces: Vec<i32> = Vec::new();
            for (&f, ks) in &parts_of {
                if is_wall(f) || !ks.contains(&k) {
                    continue;
                }
                let vs = mesh.face_vertices(f);
                if vs.len() < 3 {
                    continue;
                }
                let base = (positions.len() / 3) as u32;
                for &v in &vs {
                    positions.extend_from_slice(&mesh.position(v));
                }
                for i in 1..(vs.len() - 1) {
                    indices.push(base);
                    indices.push(base + i as u32);
                    indices.push(base + (i + 1) as u32);
                    faces.push(f);
                }
            }
            PartSkin {
                bvh: TriSoupBvh::build(&positions, &indices, None),
                faces,
            }
        })
        .collect();

    // 7. Extract outer edges of each part (skin against own wall, or open skin edge).
    let mut edges: Vec<OuterEdge> = Vec::new();
    for e in mesh.edges() {
        let fa = mesh.h_face[(e * 2) as usize];
        let fb = mesh.h_face[(e * 2 + 1) as usize];
        let mut claimed: Vec<usize> = Vec::new();
        if let Some(ks) = parts_of.get(&fa) {
            for &k in ks {
                if !claimed.contains(&k) {
                    claimed.push(k);
                }
            }
        }
        if let Some(ks) = parts_of.get(&fb) {
            for &k in ks {
                if !claimed.contains(&k) {
                    claimed.push(k);
                }
            }
        }
        if claimed.is_empty() {
            continue;
        }
        let [va, vb] = mesh.edge_vertices(e);
        let a = mesh.position(va);
        let b = mesh.position(vb);
        if !(length(sub(b, a)) > 1e-9) {
            continue;
        }
        for part in claimed {
            let (outer, wall) = if in_part(fa, part)
                && !is_wall(fa)
                && (fb < 0 || (in_part(fb, part) && is_wall(fb)))
            {
                (fa, fb)
            } else if in_part(fb, part)
                && !is_wall(fb)
                && (fa < 0 || (in_part(fa, part) && is_wall(fa)))
            {
                (fb, fa)
            } else {
                continue;
            };
            let wn = if wall >= 0 {
                face_normal(mesh, wall)
            } else {
                [0.0, 0.0, 0.0]
            };
            let c = face_normal(mesh, outer);
            let k = dot(c, wn);
            edges.push(OuterEdge {
                part,
                va,
                vb,
                a,
                b,
                n: normalize(add_scaled(c, wn, -k)),
                wall: wn,
            });
        }
    }

    // 8. Group each part's outer edges into chains & identify open side edges of walled chains.
    let mut part_chains: Vec<Vec<EdgeChain>> = Vec::with_capacity(parts.len());
    for k in 0..parts.len() {
        let indices: Vec<usize> = edges
            .iter()
            .enumerate()
            .filter_map(|(i, e)| if e.part == k { Some(i) } else { None })
            .collect();
        part_chains.push(chains_of(&edges, &indices));
    }
    let mut is_side = vec![false; edges.len()];
    for chains in &part_chains {
        for chain in chains {
            if chain.segments.iter().any(|g| length(edges[g.edge_idx].wall) > 0.0) {
                for g in &chain.segments {
                    if length(edges[g.edge_idx].wall) == 0.0 {
                        is_side[g.edge_idx] = true;
                    }
                }
            }
        }
    }

    let probe = |x: Vec3, n: Vec3, part: usize| -> Option<(Vec3, i32)> {
        let o = add_scaled(x, n, 0.005);
        let skin = &skins[part];
        let hit = skin
            .bvh
            .raycast_filtered(o, [-n[0], -n[1], -n[2]], 0.0, 0.015, |_| true)?;
        Some((add_scaled(o, n, -hit.t), skin.faces[hit.triangle]))
    };

    let measure_at = |p: Vec3,
                      t: Vec3,
                      vertex: bool,
                      e: &OuterEdge,
                      own: usize,
                      other: usize,
                      theirs: &[usize]|
     -> MeasureOutcome {
        let mut best: Option<(Vec3, f64, usize)> = None;
        for &f_idx in theirs {
            let (q, d) = closest_on_edge(p, &edges[f_idx]);
            if d <= reach && best.map_or(true, |b| d < b.1) {
                best = Some((q, d, f_idx));
            }
        }
        let Some((best_q, _, best_e_idx)) = best else {
            return MeasureOutcome::Far;
        };
        let best_e = &edges[best_e_idx];
        let n = e.n;
        let d = sub(best_q, p);
        let g = add_scaled(
            add_scaled(d, n, -dot(d, n)),
            t,
            if vertex { 0.0 } else { -dot(d, t) },
        );
        let square = normalize([
            t[1] * n[2] - t[2] * n[1],
            t[2] * n[0] - t[0] * n[2],
            t[0] * n[1] - t[1] * n[0],
        ]);
        if !vertex && dot(d, t).abs() > dot(d, square).abs() {
            return MeasureOutcome::Beside;
        }
        let across = if length(g) > 1e-9 {
            normalize(g)
        } else if dot(square, d) >= 0.0 {
            square
        } else {
            [-square[0], -square[1], -square[2]]
        };
        let side = [
            n[1] * across[2] - n[2] * across[1],
            n[2] * across[0] - n[0] * across[2],
            n[0] * across[1] - n[1] * across[0],
        ];

        let fit_skin_line = |part: usize, from: Vec3, sign: f64, pn: Vec3| -> Option<SkinLine> {
            let along = normalize(add_scaled(across, pn, -dot(across, pn)));
            let mut us: Vec<f64> = Vec::new();
            let mut hs: Vec<f64> = Vec::new();
            let mut backs: Vec<f64> = Vec::new();
            let mut normal: Option<Vec3> = None;
            let count = js_round_positive(SKIN_DEPTH / SKIN_STEP) as i32;
            for i in (1..=count).rev() {
                let back = (i as f64) * SKIN_STEP;
                let hit = probe(add_scaled(from, along, sign * back), pn, part);
                let fnrm = hit.and_then(|(_, face)| {
                    if is_treatment(face) {
                        None
                    } else {
                        Some(face_normal(mesh, face))
                    }
                });
                let (Some((hit_x, _)), Some(fnrm)) = (hit, fnrm) else {
                    if normal.is_none() {
                        continue;
                    }
                    break;
                };
                if let Some(prev_n) = normal {
                    if dot(prev_n, fnrm) < WALL_SKIN_COSINE {
                        break;
                    }
                }
                normal = Some(fnrm);
                us.push(dot(sub(hit_x, p), across));
                hs.push(dot(sub(hit_x, p), n));
                backs.push(back);
            }
            if us.len() < 2 {
                return None;
            }
            let k = us.len() - 1;
            if backs[0] - backs[k] < SKIN_WINDOW - SKIN_STEP * 0.5 {
                return None;
            }
            let u0 = us[k];
            let max_back = backs[k] + SKIN_WINDOW + 1e-12;
            let mut ts = Vec::new();
            let mut fit_hs = Vec::new();
            for i in 0..backs.len() {
                if backs[i] <= max_back {
                    ts.push((us[i] - u0) / SKIN_WINDOW);
                    fit_hs.push(hs[i]);
                }
            }
            let (h0, raw_slope) = tangent_fit(&ts, &fit_hs)?;
            let slope = raw_slope / SKIN_WINDOW;
            Some(SkinLine {
                h0,
                u0,
                slope,
                start: u0,
            })
        };

        let Some(la) = fit_skin_line(own, p, -1.0, n) else {
            return MeasureOutcome::Skipped;
        };
        let Some(lb) = fit_skin_line(other, best_q, 1.0, best_e.n) else {
            return MeasureOutcome::Skipped;
        };

        let theoretical = |l: &SkinLine, edge_pt: Vec3, face_edge: &OuterEdge| -> Option<(f64, f64)> {
            let u0 = dot(sub(edge_pt, p), across);
            let wall = face_edge.wall;
            if length(wall) == 0.0 {
                return Some((u0, 0.0));
            }
            let wn = dot(n, wall);
            let skin_normal = (wn - l.slope * dot(across, wall)) / (1.0 + l.slope * l.slope).sqrt();
            if skin_normal.abs() > WALL_SKIN_COSINE {
                return None;
            }
            let den = dot(across, wall) + l.slope * wn;
            if den.abs() < 1e-9 {
                return None;
            }
            let u = (dot(sub(edge_pt, p), wall) - l.at(0.0) * wn) / den;
            if !((u - u0).abs() <= EDGE_SHIFT) {
                return None;
            }
            let ab = sub(face_edge.b, face_edge.a);
            let x = add_scaled(add_scaled(p, across, u), n, l.at(u));
            let s = dot(sub(x, face_edge.a), ab) / dot(ab, ab);
            let clamped = s.clamp(0.0, 1.0);
            if clamped == s {
                return Some((u, 0.0));
            }
            let y = sub(add_scaled(x, ab, clamped - s), p);
            Some((dot(y, across), dot(y, side)))
        };

        let Some((ua, wa)) = theoretical(&la, p, e) else {
            return MeasureOutcome::Skipped;
        };
        let Some((ub, wb)) = theoretical(&lb, best_q, best_e) else {
            return MeasureOutcome::Skipped;
        };
        let (du, step_flush) = bisector_split(ua, la.at(ua), la.slope, ub, lb.at(ub), lb.slope);
        let dw = wb - wa;

        let visual_edge = |l: &SkinLine, part: usize, to: f64| -> (f64, f64) {
            let step_u = 0.0001;
            let from = l.start;
            let dir = js_sign(to - from);
            let mut last = (from, l.at(from));
            let mut u = from;
            while dir * (to - u) > 0.0 {
                let x = probe(add_scaled(add_scaled(p, across, u), n, l.at(u)), n, part);
                let h = x.map(|(hx, _)| dot(sub(hx, p), n));
                let Some(h) = h else {
                    return last;
                };
                if l.at(u) - h > DEPART {
                    return last;
                }
                last = (u, h);
                u += dir * step_u;
            }
            (to, l.at(to) + last.1 - l.at(last.0))
        };

        let (va_u, va_h) = visual_edge(&la, own, ua);
        let (vb_u, vb_h) = visual_edge(&lb, other, ub);
        let center = (ua + ub) * 0.5;
        let gap = if dw == 0.0 {
            du
        } else {
            js_sign(du) * (du * du + dw * dw).sqrt()
        };
        let flush = step_flush
            .max((va_h - la.at(va_u)).max(0.0))
            .max((vb_h - lb.at(vb_u)).max(0.0));
        MeasureOutcome::Measured {
            p,
            mid: add_scaled(p, across, center),
            gap,
            visual: vb_u - va_u,
            flush,
        }
    };

    let measure_row = |row: &DtsRow| -> RowMeasurement {
        let a = part_index[&row.parts[0]];
        let b = part_index[&row.parts[1]];
        let mut out: Vec<MeasuredStation> = Vec::new();
        let mut uncovered: Vec<ShutLineUncovered> = Vec::new();
        let mut counted = 0usize;
        let mut skipped = 0usize;
        let mut declared = 0.0_f64;

        for (own, other) in [(a, b), (b, a)] {
            let theirs: Vec<usize> = edges
                .iter()
                .enumerate()
                .filter_map(|(i, e)| {
                    if e.part == other && !is_side[i] {
                        Some(i)
                    } else {
                        None
                    }
                })
                .collect();
            if theirs.is_empty() {
                continue;
            }
            for chain in &part_chains[own] {
                let segments = &chain.segments;
                let mut sampled: Vec<SampledStation> = Vec::new();
                let mut seg_start: Vec<f64> = Vec::with_capacity(segments.len());
                let mut seg_len: Vec<f64> = Vec::with_capacity(segments.len());
                let mut s = 0.0_f64;

                let steps_of = |seg: &ChainSegment| -> usize {
                    (js_round_positive(length(sub(seg.to, seg.from)) / step) as usize).max(1)
                };
                let point_on = |seg: &ChainSegment, k: f64| -> Vec3 {
                    add_scaled(seg.from, sub(seg.to, seg.from), k)
                };
                let distance_to_theirs = |x: Vec3| -> f64 {
                    let mut best = f64::INFINITY;
                    for &f_idx in &theirs {
                        let d = closest_on_edge(x, &edges[f_idx]).1;
                        if d < best {
                            best = d;
                        }
                    }
                    best
                };
                let extreme = |x: Vec3, neighbors: &[Vec3]| -> bool {
                    let d0 = distance_to_theirs(x);
                    let ds: Vec<f64> = neighbors.iter().map(|&nb| distance_to_theirs(nb)).collect();
                    ds.iter().all(|&d| d0 <= d + 1e-9) || ds.iter().all(|&d| d0 >= d - 1e-9)
                };

                for (i, seg) in segments.iter().enumerate() {
                    let len = length(sub(seg.to, seg.from));
                    let t = normalize(sub(seg.to, seg.from));
                    let steps = steps_of(seg);
                    let side_flag = is_side[seg.edge_idx];
                    let seg_s = s;

                    let mut sample_at = |k: f64, vertex: bool| {
                        let pt = point_on(seg, k);
                        let res =
                            measure_at(pt, t, vertex, &edges[seg.edge_idx], own, other, &theirs);
                        let facing =
                            !matches!(res, MeasureOutcome::Far | MeasureOutcome::Beside);
                        let r = match res {
                            MeasureOutcome::Far => SampledOutcome::Far,
                            MeasureOutcome::Beside => SampledOutcome::Skipped,
                            MeasureOutcome::Skipped => SampledOutcome::Skipped,
                            MeasureOutcome::Measured {
                                p,
                                mid,
                                gap,
                                visual,
                                flush,
                            } => {
                                if side_flag {
                                    SampledOutcome::Skipped
                                } else {
                                    SampledOutcome::Measured {
                                        p,
                                        mid,
                                        gap,
                                        visual,
                                        flush,
                                    }
                                }
                            }
                        };
                        sampled.push(SampledStation {
                            s: seg_s + len * k,
                            p: pt,
                            seg: i,
                            mid: !vertex,
                            facing,
                            r,
                        });
                    };

                    let mut neighbors = vec![point_on(seg, 0.5 / (steps as f64))];
                    if i > 0 {
                        let prev = &segments[i - 1];
                        neighbors.push(point_on(prev, 1.0 - 0.5 / (steps_of(prev) as f64)));
                    } else if chain.closed && !segments.is_empty() {
                        let prev = &segments[segments.len() - 1];
                        neighbors.push(point_on(prev, 1.0 - 0.5 / (steps_of(prev) as f64)));
                    }
                    if extreme(seg.from, &neighbors) {
                        sample_at(0.0, true);
                    }
                    for k in 0..steps {
                        sample_at(((k as f64) + 0.5) / (steps as f64), false);
                    }
                    seg_start.push(seg_s);
                    seg_len.push(len);
                    s += len;
                    if !chain.closed
                        && i == segments.len() - 1
                        && extreme(seg.to, &[point_on(seg, 1.0 - 0.5 / (steps as f64))])
                    {
                        sample_at(1.0, true);
                    }
                }

                let total = s;
                let n_segs = segments.len();
                let tangent = |i: usize| -> Vec3 {
                    let g = &segments[i];
                    normalize(sub(g.to, g.from))
                };
                let turns = |i: usize, j: usize| -> bool {
                    dot(tangent(i), tangent(j)) >= WALL_SKIN_COSINE
                };
                let anchored = |run: &[usize]| -> bool {
                    let members: BTreeSet<usize> = run.iter().copied().collect();
                    let mut total_mid = 0usize;
                    let mut in_reach = 0usize;
                    for x in &sampled {
                        if members.contains(&x.seg) && x.mid {
                            if x.facing {
                                return true;
                            }
                            total_mid += 1;
                            if !matches!(x.r, SampledOutcome::Far) {
                                in_reach += 1;
                            }
                        }
                    }
                    total_mid > 0 && in_reach * 2 >= total_mid
                };

                let mut order: Vec<usize> = (0..n_segs).collect();
                let mut is_loop = false;
                if chain.closed && n_segs > 0 {
                    if let Some(cut) = (0..n_segs).find(|&i| !turns(i, (i + 1) % n_segs)) {
                        let mut rotated = Vec::with_capacity(n_segs);
                        rotated.extend_from_slice(&order[(cut + 1)..]);
                        rotated.extend_from_slice(&order[..=(cut)]);
                        order = rotated;
                    } else {
                        is_loop = true;
                    }
                }

                let mut runs: Vec<Vec<usize>> = Vec::new();
                if is_loop {
                    if anchored(&order) {
                        runs.push(order);
                    }
                } else {
                    let mut current: Vec<usize> = Vec::new();
                    for (k, &i) in order.iter().enumerate() {
                        current.push(i);
                        let next = order.get(k + 1).copied();
                        if next.map_or(true, |nj| !turns(i, nj)) {
                            if anchored(&current) {
                                runs.push(current);
                            }
                            current = Vec::new();
                        }
                    }
                }

                for run in runs {
                    let members: BTreeSet<usize> = run.iter().copied().collect();
                    let run_length: f64 = run.iter().map(|&i| seg_len[i]).sum();
                    let start = seg_start[run[0]];
                    let wrap = |v: f64| -> f64 { ((v % total) + total) % total };
                    let seq: Vec<&SampledStation> = sampled
                        .iter()
                        .filter(|x| members.contains(&x.seg))
                        .collect();
                    let origin = if is_loop {
                        seq.iter()
                            .find(|x| !matches!(x.r, SampledOutcome::Far))
                            .map_or(start, |x| x.s)
                    } else {
                        start
                    };
                    let mut at: Vec<(&SampledStation, f64)> = seq
                        .into_iter()
                        .map(|x| {
                            let pos = if chain.closed {
                                wrap(x.s - origin)
                            } else {
                                x.s - origin
                            };
                            (x, pos)
                        })
                        .collect();
                    at.sort_by(|a, b| a.1.total_cmp(&b.1));
                    declared += run_length;

                    let mut k = 0usize;
                    while k < at.len() {
                        if !matches!(at[k].0.r, SampledOutcome::Far) {
                            k += 1;
                            continue;
                        }
                        let mut j = k;
                        while j + 1 < at.len() && matches!(at[j + 1].0.r, SampledOutcome::Far) {
                            j += 1;
                        }
                        let before = if k > 0 { at[k - 1].1 } else { 0.0 };
                        let after = if j + 1 < at.len() {
                            at[j + 1].1
                        } else {
                            run_length
                        };
                        uncovered.push(ShutLineUncovered {
                            from: at[k].0.p,
                            to: at[j].0.p,
                            length: after - before,
                        });
                        k = j + 1;
                    }

                    for (x, pos) in at {
                        let end = !is_loop && (pos < ends || run_length - pos < ends);
                        if !end {
                            counted += 1;
                        }
                        match x.r {
                            SampledOutcome::Far | SampledOutcome::Skipped => {
                                if !end {
                                    skipped += 1;
                                }
                            }
                            SampledOutcome::Measured {
                                p,
                                mid,
                                gap,
                                visual,
                                flush,
                            } => {
                                out.push(MeasuredStation {
                                    p,
                                    mid,
                                    gap,
                                    visual,
                                    flush,
                                    end,
                                });
                            }
                        }
                    }
                }
            }
        }

        RowMeasurement {
            stations: out,
            counted,
            skipped,
            declared,
            uncovered,
        }
    };

    // 9. Measure all non-clearance rows first (needed for mirror symmetry comparison).
    let mut measured: BTreeMap<&str, RowMeasurement> = BTreeMap::new();
    for row in table {
        if row.clearance.is_none() {
            measured.insert(row.id.as_str(), measure_row(row));
        }
    }

    // 10. Assemble report rows.
    let mut rows: Vec<ShutLineRow> = Vec::with_capacity(table.len());
    for (idx, row) in table.iter().enumerate() {
        let limits = limits_of[idx];
        if let Some(clearance) = row.clearance {
            rows.push(measure_clearance_row(
                mesh,
                row,
                clearance.min,
                reach,
                limits,
            ));
            continue;
        }
        let zone = row.zone.unwrap_or(ShutLineZone::A);
        let exception = exception_of[idx];
        let m = &measured[row.id.as_str()];
        let s = &m.stations;
        let coverage = if m.counted == 0 {
            if s.is_empty() { 0.0 } else { 1.0 }
        } else {
            ((m.counted - m.skipped) as f64) / (m.counted as f64)
        };
        let holes = m.uncovered.iter().any(|u| u.length > step);
        let uncov_sum: f64 = m.uncovered.iter().map(|u| u.length).sum();
        let measured_length = m.declared - uncov_sum;

        if s.len() < 3 {
            rows.push(ShutLineRow {
                id: row.id.clone(),
                parts: row.parts.clone(),
                zone,
                limits,
                samples: s.len(),
                skipped: m.skipped,
                coverage,
                declared_length: Some(m.declared),
                measured_length: Some(measured_length),
                uncovered: Some(m.uncovered.clone()),
                gap: None,
                visual_gap: None,
                flush: None,
                parallelism: None,
                symmetry_delta: None,
                worst: None,
                break_result: None,
                failures: vec![ShutLineCheck::Unmeasured],
                excepted: Vec::new(),
                exception: exception.cloned(),
                clearance: None,
                status: ShutLineStatus::Unmeasured,
                seam_points: s.iter().map(|x| x.mid).collect(),
            });
            continue;
        }

        let gaps: Vec<f64> = s.iter().map(|x| x.gap).collect();
        let gap = compute_stats(&gaps);
        let inner: Vec<f64> = s.iter().filter(|x| !x.end).map(|x| x.gap).collect();
        let parallelism = if inner.is_empty() {
            gap.max - gap.min
        } else {
            let mut lo = f64::INFINITY;
            let mut hi = f64::NEG_INFINITY;
            for &v in &inner {
                if v < lo {
                    lo = v;
                }
                if v > hi {
                    hi = v;
                }
            }
            hi - lo
        };
        let flush = s.iter().map(|x| x.flush).fold(f64::NEG_INFINITY, f64::max);
        let visuals: Vec<f64> = s.iter().map(|x| x.visual).collect();
        let visual_gap = compute_stats(&visuals);

        let off = |x: &MeasuredStation| -> f64 {
            (limits.gap[0] - x.gap).max(x.gap - limits.gap[1]).max(0.0)
        };
        let mut worst = s[0];
        let mut worst_off = off(&worst);
        for x in s {
            let o = off(x);
            if o > worst_off {
                worst = *x;
                worst_off = o;
            }
        }

        let symmetry_delta = row
            .mirror
            .as_deref()
            .and_then(|mid| measured.get(mid))
            .and_then(|mm| {
                if mm.stations.len() < 3 {
                    None
                } else {
                    let mirror_mean = mm.stations.iter().map(|x| x.gap).sum::<f64>()
                        / (mm.stations.len() as f64);
                    Some((gap.mean - mirror_mean).abs())
                }
            });

        let mut failures: Vec<ShutLineCheck> = Vec::new();
        let mut excepted: Vec<ShutLineCheck> = Vec::new();

        // Check each limited metric in exact TS order:
        // gap, flush, parallelism, symmetry, coverage, unmeasured (holes), visualGap, break.
        if gap.min < limits.gap[0] || gap.max > limits.gap[1] {
            let exc_pass = exception
                .and_then(|e| e.limits.gap)
                .is_some_and(|b| !(gap.min < b[0] || gap.max > b[1]));
            if exc_pass {
                excepted.push(ShutLineCheck::Gap);
            } else {
                failures.push(ShutLineCheck::Gap);
            }
        }
        if flush > limits.flush {
            let exc_pass = exception
                .and_then(|e| e.limits.flush)
                .is_some_and(|b| !(flush > b));
            if exc_pass {
                excepted.push(ShutLineCheck::Flush);
            } else {
                failures.push(ShutLineCheck::Flush);
            }
        }
        if parallelism > limits.parallelism {
            let exc_pass = exception
                .and_then(|e| e.limits.parallelism)
                .is_some_and(|b| !(parallelism > b));
            if exc_pass {
                excepted.push(ShutLineCheck::Parallelism);
            } else {
                failures.push(ShutLineCheck::Parallelism);
            }
        }
        if let Some(sym) = symmetry_delta {
            if sym > limits.symmetry {
                let exc_pass = exception
                    .and_then(|e| e.limits.symmetry)
                    .is_some_and(|b| !(sym > b));
                if exc_pass {
                    excepted.push(ShutLineCheck::Symmetry);
                } else {
                    failures.push(ShutLineCheck::Symmetry);
                }
            }
        }
        if coverage < LINE_COVERAGE {
            failures.push(ShutLineCheck::Coverage);
        }
        if holes {
            if exception.is_none() {
                failures.push(ShutLineCheck::Unmeasured);
            } else {
                excepted.push(ShutLineCheck::Unmeasured);
            }
        }
        if visual_gap.max > limits.visual_gap {
            let exc_pass = exception
                .and_then(|e| e.limits.visual_gap)
                .is_some_and(|b| !(visual_gap.max > b));
            if exc_pass {
                excepted.push(ShutLineCheck::VisualGap);
            } else {
                failures.push(ShutLineCheck::VisualGap);
            }
        }

        let mut break_result = None;
        if let Some(drawn) = breaks_by_row.get(row.id.as_str()) {
            let frame = drawn.view_frame;
            let projected: Vec<[f64; 2]> = s
                .iter()
                .map(|x| [dot(x.mid, frame.right), dot(x.mid, frame.up)])
                .collect();
            let seam = along_line(&projected);
            let brk = compare_lines_2d(&drawn.polyline_2d, &seam, 0.05, drawn.inset);
            if brk.max > drawn.tolerance
                || brk.back > drawn.tolerance
                || brk.coverage < LINE_COVERAGE
            {
                failures.push(ShutLineCheck::Break);
            }
            break_result = Some(brk);
        }

        let status = if failures.contains(&ShutLineCheck::Unmeasured) {
            ShutLineStatus::Unmeasured
        } else if !failures.is_empty() {
            ShutLineStatus::Fail
        } else if !excepted.is_empty() {
            ShutLineStatus::Excepted
        } else {
            ShutLineStatus::Pass
        };

        rows.push(ShutLineRow {
            id: row.id.clone(),
            parts: row.parts.clone(),
            zone,
            limits,
            samples: s.len(),
            skipped: m.skipped,
            coverage,
            declared_length: Some(m.declared),
            measured_length: Some(measured_length),
            uncovered: Some(m.uncovered.clone()),
            gap: Some(gap),
            visual_gap: Some(visual_gap),
            flush: Some(flush),
            parallelism: Some(parallelism),
            symmetry_delta,
            worst: Some(ShutLineWorst {
                at: worst.p,
                gap: worst.gap,
                flush: worst.flush,
            }),
            break_result,
            failures,
            excepted,
            exception: exception.cloned(),
            clearance: None,
            status,
            seam_points: s.iter().map(|x| x.mid).collect(),
        });
    }

    let mut counts = ShutLineCounts::default();
    for r in &rows {
        match r.status {
            ShutLineStatus::Pass => counts.pass += 1,
            ShutLineStatus::Fail => counts.fail += 1,
            ShutLineStatus::Excepted => counts.excepted += 1,
            ShutLineStatus::Unmeasured => counts.unmeasured += 1,
        }
    }
    let pass = counts.fail == 0 && counts.unmeasured == 0;
    Ok(ShutLineReport { rows, pass, counts })
}

// ---- JSON Serialization & Parsing ---------------------------------------------------------

fn fmt_vec3(v: Vec3) -> String {
    format!("[{},{},{}]", fmt_f64(v[0]), fmt_f64(v[1]), fmt_f64(v[2]))
}

fn fmt_limits(l: &ShutLineLimits) -> String {
    format!(
        "{{\"gap\":[{},{}],\"flush\":{},\"parallelism\":{},\"symmetry\":{},\"visualGap\":{}}}",
        fmt_f64(l.gap[0]),
        fmt_f64(l.gap[1]),
        fmt_f64(l.flush),
        fmt_f64(l.parallelism),
        fmt_f64(l.symmetry),
        fmt_f64(l.visual_gap),
    )
}

fn fmt_partial_limits(l: &PartialShutLineLimits) -> String {
    let mut parts = Vec::new();
    if let Some([lo, hi]) = l.gap {
        parts.push(format!("\"gap\":[{},{}]", fmt_f64(lo), fmt_f64(hi)));
    }
    if let Some(v) = l.flush {
        parts.push(format!("\"flush\":{}", fmt_f64(v)));
    }
    if let Some(v) = l.parallelism {
        parts.push(format!("\"parallelism\":{}", fmt_f64(v)));
    }
    if let Some(v) = l.symmetry {
        parts.push(format!("\"symmetry\":{}", fmt_f64(v)));
    }
    if let Some(v) = l.visual_gap {
        parts.push(format!("\"visualGap\":{}", fmt_f64(v)));
    }
    format!("{{{}}}", parts.join(","))
}

fn fmt_exception(e: &ShutLineException) -> String {
    format!(
        "{{\"limits\":{},\"reason\":{},\"date\":{}}}",
        fmt_partial_limits(&e.limits),
        json_escape(&e.reason),
        json_escape(&e.date),
    )
}

fn fmt_stats(s: &ShutLineStats) -> String {
    format!(
        "{{\"min\":{},\"max\":{},\"mean\":{},\"p10\":{},\"median\":{},\"p90\":{}}}",
        fmt_f64(s.min),
        fmt_f64(s.max),
        fmt_f64(s.mean),
        fmt_f64(s.p10),
        fmt_f64(s.median),
        fmt_f64(s.p90),
    )
}

impl ShutLineRow {
    fn to_json_inner(&self, check_prefix: Option<&str>, include_seams: bool) -> String {
        let mut fields = Vec::new();
        if let Some(chk) = check_prefix {
            fields.push(format!("\"check\":{}", json_escape(chk)));
        }
        fields.push(format!("\"id\":{}", json_escape(&self.id)));
        fields.push(format!(
            "\"parts\":[{},{}]",
            json_escape(&self.parts[0]),
            json_escape(&self.parts[1]),
        ));
        fields.push(format!("\"zone\":{}", json_escape(self.zone.as_str())));
        fields.push(format!("\"limits\":{}", fmt_limits(&self.limits)));
        fields.push(format!("\"samples\":{}", self.samples));
        fields.push(format!("\"skipped\":{}", self.skipped));
        fields.push(format!("\"coverage\":{}", fmt_f64(self.coverage)));
        if let Some(v) = self.declared_length {
            fields.push(format!("\"declaredLength\":{}", fmt_f64(v)));
        }
        if let Some(v) = self.measured_length {
            fields.push(format!("\"measuredLength\":{}", fmt_f64(v)));
        }
        if let Some(unc) = &self.uncovered {
            let items: Vec<String> = unc
                .iter()
                .map(|u| {
                    format!(
                        "{{\"from\":{},\"to\":{},\"length\":{}}}",
                        fmt_vec3(u.from),
                        fmt_vec3(u.to),
                        fmt_f64(u.length),
                    )
                })
                .collect();
            fields.push(format!("\"uncovered\":[{}]", items.join(",")));
        }
        if let Some(exc) = &self.exception {
            fields.push(format!("\"exception\":{}", fmt_exception(exc)));
        }
        if let Some(g) = &self.gap {
            fields.push(format!("\"gap\":{}", fmt_stats(g)));
        }
        if let Some(vg) = &self.visual_gap {
            fields.push(format!("\"visualGap\":{}", fmt_stats(vg)));
        }
        if let Some(v) = self.flush {
            fields.push(format!("\"flush\":{}", fmt_f64(v)));
        }
        if let Some(v) = self.parallelism {
            fields.push(format!("\"parallelism\":{}", fmt_f64(v)));
        }
        if let Some(v) = self.symmetry_delta {
            fields.push(format!("\"symmetryDelta\":{}", fmt_f64(v)));
        }
        if let Some(w) = &self.worst {
            fields.push(format!(
                "\"worst\":{{\"at\":{},\"gap\":{},\"flush\":{}}}",
                fmt_vec3(w.at),
                fmt_f64(w.gap),
                fmt_f64(w.flush),
            ));
        }
        if let Some(b) = &self.break_result {
            fields.push(format!(
                "\"break\":{{\"max\":{},\"back\":{},\"coverage\":{}}}",
                fmt_f64(b.max),
                fmt_f64(b.back),
                fmt_f64(b.coverage),
            ));
        }
        if let Some(c) = &self.clearance {
            fields.push(format!(
                "\"clearance\":{{\"min\":{},\"distance\":{},\"at\":{}}}",
                fmt_f64(c.min),
                fmt_f64(c.distance),
                fmt_vec3(c.at),
            ));
        }
        let fails: Vec<String> = self
            .failures
            .iter()
            .map(|c| json_escape(c.as_str()))
            .collect();
        fields.push(format!("\"failures\":[{}]", fails.join(",")));
        let excs: Vec<String> = self
            .excepted
            .iter()
            .map(|c| json_escape(c.as_str()))
            .collect();
        fields.push(format!("\"excepted\":[{}]", excs.join(",")));
        fields.push(format!("\"status\":{}", json_escape(self.status.as_str())));
        if include_seams {
            let pts: Vec<String> = self.seam_points.iter().map(|&p| fmt_vec3(p)).collect();
            fields.push(format!("\"seamPoints\":[{}]", pts.join(",")));
        }
        format!("{{{}}}", fields.join(","))
    }

    pub fn to_json(&self) -> String {
        self.to_json_inner(None, false)
    }
}

impl ShutLineReport {
    /// Serialize to the exact JS `ShutLineReport` JSON schema.
    pub fn to_json(&self) -> String {
        let rows: Vec<String> = self.rows.iter().map(|r| r.to_json_inner(None, false)).collect();
        format!(
            "{{\"rows\":[{}],\"pass\":{},\"counts\":{{\"pass\":{},\"fail\":{},\"excepted\":{},\"unmeasured\":{}}}}}",
            rows.join(","),
            if self.pass { "true" } else { "false" },
            self.counts.pass,
            self.counts.fail,
            self.counts.excepted,
            self.counts.unmeasured,
        )
    }

    /// Serialize like `to_json()` plus `"seamPoints"` per row for TS-side break projection.
    pub fn to_json_with_seams(&self) -> String {
        let rows: Vec<String> = self.rows.iter().map(|r| r.to_json_inner(None, true)).collect();
        format!(
            "{{\"rows\":[{}],\"pass\":{},\"counts\":{{\"pass\":{},\"fail\":{},\"excepted\":{},\"unmeasured\":{}}}}}",
            rows.join(","),
            if self.pass { "true" } else { "false" },
            self.counts.pass,
            self.counts.fail,
            self.counts.excepted,
            self.counts.unmeasured,
        )
    }
}

// ---- Optional JSON Input Decoders (for C-ABI / WASM wiring) -------------------------------

fn parse_partial_limits_json(val: &JsonValue) -> Result<PartialShutLineLimits, BevelError> {
    let JsonValue::Object(entries) = val else {
        return Err(invalid("limits is an object", "{}".to_string()));
    };
    let mut out = PartialShutLineLimits::default();
    for (k, v) in entries {
        match k.as_str() {
            "gap" => match v {
                JsonValue::Array(items) if items.len() == 2 => {
                    let lo = items[0].as_f64().unwrap_or(f64::NAN);
                    let hi = items[1].as_f64().unwrap_or(f64::NAN);
                    out.gap = Some([lo, hi]);
                }
                _ => out.invalid_gap = true,
            },
            "flush" => out.flush = Some(v.as_f64().unwrap_or(f64::NAN)),
            "parallelism" => out.parallelism = Some(v.as_f64().unwrap_or(f64::NAN)),
            "symmetry" => out.symmetry = Some(v.as_f64().unwrap_or(f64::NAN)),
            "visualGap" => out.visual_gap = Some(v.as_f64().unwrap_or(f64::NAN)),
            other => out.unknown_keys.push(other.to_string()),
        }
    }
    Ok(out)
}

pub(crate) fn parse_dts_row_json(val: &JsonValue) -> Result<DtsRow, BevelError> {
    let id = val
        .get("id")
        .and_then(JsonValue::as_str)
        .unwrap_or("")
        .to_string();
    let parts = match val.get("parts") {
        Some(JsonValue::Array(items)) if items.len() == 2 => [
            items[0].as_str().unwrap_or("").to_string(),
            items[1].as_str().unwrap_or("").to_string(),
        ],
        _ => {
            return Err(invalid(
                "a seam row names two different parts (face tags)",
                format!("{{\"id\":{}}}", json_escape(&id)),
            ));
        }
    };
    let zone = match val.get("zone") {
        None | Some(JsonValue::Null) => None,
        Some(JsonValue::String(s)) => match ShutLineZone::parse(s) {
            Some(z) => Some(z),
            None => {
                return Err(invalid(
                    "zone is 'A', 'B' or 'C'",
                    format!("{{\"id\":{},\"zone\":{}}}", json_escape(&id), json_escape(s)),
                ));
            }
        },
        Some(other) => {
            return Err(invalid(
                "zone is 'A', 'B' or 'C'",
                format!(
                    "{{\"id\":{},\"zone\":{}}}",
                    json_escape(&id),
                    other.to_raw_json()
                ),
            ));
        }
    };
    let limits = match val.get("limits") {
        None | Some(JsonValue::Null) => None,
        Some(v) => Some(parse_partial_limits_json(v)?),
    };
    let mirror = val
        .get("mirror")
        .and_then(JsonValue::as_str)
        .map(String::from);
    let break_ref = match val.get("break") {
        None | Some(JsonValue::Null) => None,
        Some(v) => Some(DtsBreakRef {
            drawing: v
                .get("drawing")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_string(),
            item: v
                .get("item")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_string(),
        }),
    };
    let exception = match val.get("exception") {
        None | Some(JsonValue::Null) => None,
        Some(v) => {
            let exc_limits = match v.get("limits") {
                Some(lv) => parse_partial_limits_json(lv)?,
                None => PartialShutLineLimits::default(),
            };
            let reason = v
                .get("reason")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_string();
            let date = v
                .get("date")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_string();
            Some(ShutLineException {
                limits: exc_limits,
                reason,
                date,
            })
        }
    };
    let clearance = match val.get("clearance") {
        None | Some(JsonValue::Null) => None,
        Some(v) => Some(DtsClearance {
            min: v.get("min").and_then(JsonValue::as_f64).unwrap_or(f64::NAN),
        }),
    };
    Ok(DtsRow {
        id,
        parts,
        zone,
        limits,
        mirror,
        break_ref,
        exception,
        clearance,
    })
}

impl ShutLineOptions {
    pub fn from_json(input: &str) -> Result<Self, BevelError> {
        let root = parse_json(input).map_err(|e| invalid(e, "{}".to_string()))?;
        let table = match root.get("table") {
            Some(JsonValue::Array(items)) => items
                .iter()
                .map(parse_dts_row_json)
                .collect::<Result<Vec<_>, _>>()?,
            _ => Vec::new(),
        };
        let step = root.get("step").and_then(JsonValue::as_f64);
        let reach = root.get("reach").and_then(JsonValue::as_f64);
        let ends = root.get("ends").and_then(JsonValue::as_f64);
        Ok(Self {
            table,
            step,
            reach,
            ends,
        })
    }
}

fn parse_vec3_json(val: &JsonValue) -> Result<Vec3, BevelError> {
    let JsonValue::Array(items) = val else {
        return Err(invalid("expected 3-element vector", "{}".to_string()));
    };
    if items.len() != 3 {
        return Err(invalid("expected 3-element vector", "{}".to_string()));
    }
    Ok([
        items[0].as_f64().unwrap_or(0.0),
        items[1].as_f64().unwrap_or(0.0),
        items[2].as_f64().unwrap_or(0.0),
    ])
}

impl PreResolvedBreak {
    pub fn vec_from_json(input: &str) -> Result<Vec<Self>, BevelError> {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let root = parse_json(trimmed).map_err(|e| invalid(e, "{}".to_string()))?;
        let JsonValue::Array(items) = root else {
            return Err(invalid("breaks must be a JSON array", "{}".to_string()));
        };
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            let id = item
                .get("id")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_string();
            let vf = item
                .get("viewFrame")
                .or_else(|| item.get("view_frame"))
                .ok_or_else(|| invalid("break missing viewFrame", "{}".to_string()))?;
            let origin = vf
                .get("origin")
                .map(parse_vec3_json)
                .transpose()?
                .unwrap_or([0.0; 3]);
            let right = parse_vec3_json(
                vf.get("right")
                    .ok_or_else(|| invalid("viewFrame missing right", "{}".to_string()))?,
            )?;
            let up = parse_vec3_json(
                vf.get("up")
                    .ok_or_else(|| invalid("viewFrame missing up", "{}".to_string()))?,
            )?;
            let forward = vf
                .get("forward")
                .map(parse_vec3_json)
                .transpose()?
                .unwrap_or([0.0; 3]);
            let poly_val = item
                .get("polyline2d")
                .or_else(|| item.get("polyline_2d"))
                .or_else(|| item.get("line"))
                .ok_or_else(|| invalid("break missing polyline2d", "{}".to_string()))?;
            let JsonValue::Array(pts) = poly_val else {
                return Err(invalid("polyline2d must be an array", "{}".to_string()));
            };
            let mut polyline_2d = Vec::with_capacity(pts.len());
            for p in pts {
                if let JsonValue::Array(coords) = p {
                    if coords.len() >= 2 {
                        polyline_2d.push([
                            coords[0].as_f64().unwrap_or(0.0),
                            coords[1].as_f64().unwrap_or(0.0),
                        ]);
                    }
                }
            }
            let inset = item.get("inset").and_then(JsonValue::as_f64).unwrap_or(0.0);
            let tolerance = item
                .get("tolerance")
                .and_then(JsonValue::as_f64)
                .unwrap_or(0.002);
            out.push(PreResolvedBreak {
                id,
                view_frame: ViewFrame {
                    origin,
                    right,
                    up,
                    forward,
                },
                polyline_2d,
                inset,
                tolerance,
            });
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a shelled panel box (skin on top z = `z`, wall roles `rim` on sides and `inner` on bottom).
    fn add_shelled_panel(
        mesh: &mut EditMesh,
        tag_name: &str,
        x_lo: f64,
        x_hi: f64,
        y_lo: f64,
        y_hi: f64,
        z_top: f64,
        thickness: f64,
    ) {
        let tag = mesh.tag_index(tag_name, true);
        let rim_role = mesh.name_index_role("rim");
        let inner_role = mesh.name_index_role("inner");
        let z_bot = z_top - thickness;
        let pts = [
            [x_lo, y_lo, z_top], // 0
            [x_hi, y_lo, z_top], // 1
            [x_hi, y_hi, z_top], // 2
            [x_lo, y_hi, z_top], // 3
            [x_lo, y_lo, z_bot], // 4
            [x_hi, y_lo, z_bot], // 5
            [x_hi, y_hi, z_bot], // 6
            [x_lo, y_hi, z_bot], // 7
        ];
        let v: Vec<i32> = pts
            .iter()
            .map(|p| mesh.add_vertex(p[0], p[1], p[2]).unwrap())
            .collect();
        // Top skin (+z)
        let f_top = mesh.add_face(&[v[0], v[1], v[2], v[3]], 0).unwrap();
        mesh.add_tag(f_top, tag);
        // Bottom inner (-z)
        let f_bot = mesh.add_face(&[v[4], v[7], v[6], v[5]], 0).unwrap();
        mesh.add_tag(f_bot, tag);
        mesh.f_role[f_bot as usize] = inner_role;
        // 4 rim walls
        let walls = [
            [v[0], v[4], v[5], v[1]], // -y
            [v[1], v[5], v[6], v[2]], // +x
            [v[2], v[6], v[7], v[3]], // +y
            [v[3], v[7], v[4], v[0]], // -x
        ];
        for w in walls {
            let fw = mesh.add_face(&w, 0).unwrap();
            mesh.add_tag(fw, tag);
            mesh.f_role[fw as usize] = rim_role;
        }
    }

    fn make_pair(gap: f64, step_z: f64) -> EditMesh {
        let mut mesh = EditMesh::new();
        add_shelled_panel(&mut mesh, "a", -0.3, -gap * 0.5, -0.2, 0.2, 0.0, 0.003);
        add_shelled_panel(&mut mesh, "b", gap * 0.5, 0.3, -0.2, 0.2, step_z, 0.003);
        mesh
    }

    fn make_tapered_pair(gap_lo: f64, gap_hi: f64) -> EditMesh {
        let mut mesh = EditMesh::new();
        let rim_role = mesh.name_index_role("rim");
        let inner_role = mesh.name_index_role("inner");
        for (side, name) in [(-1.0_f64, "a"), (1.0_f64, "b")] {
            let tag = mesh.tag_index(name, true);
            let x_far = side * 0.3;
            let x_lo = side * gap_lo * 0.5;
            let x_hi = side * gap_hi * 0.5;
            let top_pts = if side < 0.0 {
                [
                    [x_far, -0.2, 0.0],
                    [x_lo, -0.2, 0.0],
                    [x_hi, 0.2, 0.0],
                    [x_far, 0.2, 0.0],
                ]
            } else {
                [
                    [x_lo, -0.2, 0.0],
                    [x_far, -0.2, 0.0],
                    [x_far, 0.2, 0.0],
                    [x_hi, 0.2, 0.0],
                ]
            };
            let mut v = Vec::with_capacity(8);
            for p in top_pts {
                v.push(mesh.add_vertex(p[0], p[1], p[2]).unwrap());
            }
            for p in top_pts {
                v.push(mesh.add_vertex(p[0], p[1], p[2] - 0.003).unwrap());
            }
            let f_top = mesh.add_face(&[v[0], v[1], v[2], v[3]], 0).unwrap();
            mesh.add_tag(f_top, tag);
            let f_bot = mesh.add_face(&[v[4], v[7], v[6], v[5]], 0).unwrap();
            mesh.add_tag(f_bot, tag);
            mesh.f_role[f_bot as usize] = inner_role;
            for w in [
                [v[0], v[4], v[5], v[1]],
                [v[1], v[5], v[6], v[2]],
                [v[2], v[6], v[7], v[3]],
                [v[3], v[7], v[4], v[0]],
            ] {
                let fw = mesh.add_face(&w, 0).unwrap();
                mesh.add_tag(fw, tag);
                mesh.f_role[fw as usize] = rim_role;
            }
        }
        mesh
    }

    fn base_row(id: &str, a: &str, b: &str) -> DtsRow {
        DtsRow {
            id: id.to_string(),
            parts: [a.to_string(), b.to_string()],
            zone: Some(ShutLineZone::A),
            limits: None,
            mirror: None,
            break_ref: None,
            exception: None,
            clearance: None,
        }
    }

    #[test]
    fn uniform_3_5mm_seam_passes_zone_a() {
        let mesh = make_pair(0.0035, 0.0);
        let opts = ShutLineOptions {
            table: vec![base_row("D", "a", "b")],
            ..Default::default()
        };
        let report = measure_shut_lines(&mesh, &opts, &[]).unwrap();
        assert!(report.pass);
        assert_eq!(report.counts.pass, 1);
        let r = &report.rows[0];
        assert_eq!(r.status, ShutLineStatus::Pass);
        assert!(r.failures.is_empty());
        assert!((r.gap.unwrap().mean - 0.0035).abs() < 1e-5);
        assert!(r.flush.unwrap() < 1e-5);
        assert!(r.parallelism.unwrap() < 2e-5);
        assert!(r.samples > 40);
        assert!((r.coverage - 1.0).abs() < 1e-9);
        assert!(shut_line_issues(&report).is_empty());
        let json = report.to_json();
        assert!(json.contains("\"pass\":true"));
        assert!(json.contains("\"status\":\"pass\""));
    }

    #[test]
    fn step_1mm_fails_flush_and_emits_error_issue() {
        let mesh = make_pair(0.0035, 0.001);
        let opts = ShutLineOptions {
            table: vec![base_row("D", "a", "b")],
            ..Default::default()
        };
        let report = measure_shut_lines(&mesh, &opts, &[]).unwrap();
        assert!(!report.pass);
        let r = &report.rows[0];
        assert_eq!(r.failures, vec![ShutLineCheck::Flush]);
        assert!((r.flush.unwrap() - 0.001).abs() < 1e-4);
        let issues = shut_line_issues(&report);
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].code, "shut-line");
        assert_eq!(issues[0].severity, Severity::Error);
    }

    #[test]
    fn tapered_seam_fails_parallelism() {
        let mesh = make_tapered_pair(0.0033, 0.0037);
        let opts = ShutLineOptions {
            table: vec![base_row("D", "a", "b")],
            ..Default::default()
        };
        let report = measure_shut_lines(&mesh, &opts, &[]).unwrap();
        let r = &report.rows[0];
        assert_eq!(r.failures, vec![ShutLineCheck::Parallelism]);
        assert!(r.parallelism.unwrap() > 0.0003);
    }

    #[test]
    fn mirror_symmetry_and_exception_checks() {
        let mut mesh = EditMesh::new();
        add_shelled_panel(&mut mesh, "l-a", -1.3, -1.0 - 0.00165, -0.2, 0.2, 0.0, 0.003);
        add_shelled_panel(&mut mesh, "l-b", -1.0 + 0.00165, -0.7, -0.2, 0.2, 0.0, 0.003);
        add_shelled_panel(&mut mesh, "r-a", 0.7, 1.0 - 0.00185, -0.2, 0.2, 0.0, 0.003);
        add_shelled_panel(&mut mesh, "r-b", 1.0 + 0.00185, 1.3, -0.2, 0.2, 0.0, 0.003);

        let mut rl = base_row("L", "l-a", "l-b");
        rl.mirror = Some("R".to_string());
        let mut rr = base_row("R", "r-a", "r-b");
        rr.mirror = Some("L".to_string());

        let report = measure_shut_lines(
            &mesh,
            &ShutLineOptions {
                table: vec![rl.clone(), rr.clone()],
                ..Default::default()
            },
            &[],
        )
        .unwrap();
        assert!(!report.pass);
        assert_eq!(report.rows[0].failures, vec![ShutLineCheck::Symmetry]);
        assert_eq!(report.rows[1].failures, vec![ShutLineCheck::Symmetry]);
        assert!((report.rows[0].symmetry_delta.unwrap() - 0.0004).abs() < 1e-4);

        // With an exception on symmetry (and an unused flush exception):
        rl.exception = Some(ShutLineException {
            limits: PartialShutLineLimits {
                symmetry: Some(0.0006),
                flush: Some(0.0006),
                ..Default::default()
            },
            reason: "mirror tolerance".to_string(),
            date: "2026-04-01".to_string(),
        });
        rr.exception = Some(ShutLineException {
            limits: PartialShutLineLimits {
                symmetry: Some(0.0006),
                ..Default::default()
            },
            reason: "mirror tolerance".to_string(),
            date: "2026-04-01".to_string(),
        });
        let report_exc = measure_shut_lines(
            &mesh,
            &ShutLineOptions {
                table: vec![rl, rr],
                ..Default::default()
            },
            &[],
        )
        .unwrap();
        assert!(report_exc.pass);
        assert_eq!(report_exc.counts.excepted, 2);
        let issues = shut_line_issues(&report_exc);
        // 2 excepted warnings + 1 exception-unused warning (flush on L).
        assert_eq!(issues.len(), 3);
        assert!(issues.iter().all(|i| i.severity == Severity::Warn));
        assert!(issues
            .iter()
            .any(|i| i.detail_json.contains("\"check\":\"exception-unused\"")));
    }

    #[test]
    fn clearance_row_pass_and_fail() {
        let mesh = make_pair(0.03, 0.0);
        let mut row = base_row("C1", "a", "b");
        row.clearance = Some(DtsClearance { min: 0.02 });
        let ok_rep = measure_shut_lines(
            &mesh,
            &ShutLineOptions {
                table: vec![row.clone()],
                ..Default::default()
            },
            &[],
        )
        .unwrap();
        assert!(ok_rep.pass);
        assert!((ok_rep.rows[0].clearance.unwrap().distance - 0.03).abs() < 1e-6);

        row.clearance = Some(DtsClearance { min: 0.04 });
        let fail_rep = measure_shut_lines(
            &mesh,
            &ShutLineOptions {
                table: vec![row],
                ..Default::default()
            },
            &[],
        )
        .unwrap();
        assert!(!fail_rep.pass);
        assert_eq!(fail_rep.rows[0].failures, vec![ShutLineCheck::Clearance]);
    }

    #[test]
    fn pre_resolved_break_curve_pass_and_fail() {
        let mesh = make_pair(0.0035, 0.0);
        let mut row = base_row("D", "a", "b");
        row.break_ref = Some(DtsBreakRef {
            drawing: "sheet".to_string(),
            item: "shut".to_string(),
        });
        let frame = ViewFrame {
            origin: [0.0, 0.0, 0.0],
            right: [1.0, 0.0, 0.0],
            up: [0.0, 1.0, 0.0],
            forward: [0.0, 0.0, -1.0],
        };
        let on_break = PreResolvedBreak {
            id: "D".to_string(),
            view_frame: frame,
            polyline_2d: vec![[0.0, -0.2], [0.0, 0.2]],
            inset: 0.0,
            tolerance: 0.002,
        };
        let rep = measure_shut_lines(
            &mesh,
            &ShutLineOptions {
                table: vec![row.clone()],
                ..Default::default()
            },
            &[on_break],
        )
        .unwrap();
        assert!(rep.pass);
        assert!(rep.rows[0].break_result.unwrap().max < 0.0005);
        assert!(rep.rows[0].break_result.unwrap().coverage > 0.98);

        let off_break = PreResolvedBreak {
            id: "D".to_string(),
            view_frame: frame,
            polyline_2d: vec![[0.005, -0.2], [0.005, 0.2]],
            inset: 0.0,
            tolerance: 0.002,
        };
        let rep_off = measure_shut_lines(
            &mesh,
            &ShutLineOptions {
                table: vec![row],
                ..Default::default()
            },
            &[off_break],
        )
        .unwrap();
        assert!(!rep_off.pass);
        assert_eq!(rep_off.rows[0].failures, vec![ShutLineCheck::Break]);
    }

    #[test]
    fn invalid_dts_tables_return_model_invalid_argument() {
        let mesh = make_pair(0.0035, 0.0);
        let cases: Vec<Vec<DtsRow>> = vec![
            vec![],
            vec![base_row("D", "a", "a")],
            vec![base_row("D", "a", "b"), base_row("D", "a", "b")],
            vec![{
                let mut r = base_row("D", "a", "b");
                r.mirror = Some("X".to_string());
                r
            }],
            vec![{
                let mut r = base_row("D", "a", "b");
                r.mirror = Some("D".to_string());
                r
            }],
            vec![
                {
                    let mut r = base_row("D", "a", "b");
                    r.mirror = Some("E".to_string());
                    r
                },
                base_row("E", "a", "b"),
            ],
            vec![{
                let mut r = base_row("D", "a", "b");
                r.limits = Some(PartialShutLineLimits {
                    gap: Some([0.0036, 0.0034]),
                    ..Default::default()
                });
                r
            }],
            vec![{
                let mut r = base_row("D", "a", "b");
                r.limits = Some(PartialShutLineLimits {
                    visual_gap: Some(0.01),
                    ..Default::default()
                });
                r
            }],
            vec![{
                let mut r = base_row("D", "a", "b");
                r.clearance = Some(DtsClearance { min: 0.02 });
                r.limits = Some(PartialShutLineLimits {
                    flush: Some(0.0001),
                    ..Default::default()
                });
                r
            }],
            vec![{
                let mut r = base_row("D", "a", "b");
                r.exception = Some(ShutLineException {
                    limits: PartialShutLineLimits {
                        flush: Some(0.001),
                        ..Default::default()
                    },
                    reason: "ok".to_string(),
                    date: "2026-02-29".to_string(), // non-leap year!
                });
                r
            }],
        ];
        for table in cases {
            let err = measure_shut_lines(
                &mesh,
                &ShutLineOptions {
                    table,
                    ..Default::default()
                },
                &[],
            )
            .unwrap_err();
            assert_eq!(err.code, "model-invalid-argument");
        }
    }

    #[test]
    fn crease_across_shut_centred_and_off_centre_and_stepped() {
        let build_creased = |degrees: f64, off_centre: bool, lift: f64| -> EditMesh {
            let mut mesh = EditMesh::new();
            let rim_role = mesh.name_index_role("rim");
            let inner_role = mesh.name_index_role("inner");
            let half = (degrees * std::f64::consts::PI / 360.0).tan();
            let (ta, tb) = if off_centre {
                (0.0, (degrees * std::f64::consts::PI / 180.0).tan())
            } else {
                (half, half)
            };
            let g = 0.00175;
            let x0 = if off_centre { g } else { 0.0 };
            let za = |x: f64| ta * (x0 - x);
            let zb = |x: f64| tb * (x - x0) + lift;
            // Panel A
            let tag_a = mesh.tag_index("a", true);
            let na = normalize([ta, 0.0, 1.0]);
            let top_a = [
                [-0.3, -0.2, za(-0.3)],
                [-g, -0.2, za(-g)],
                [-g, 0.2, za(-g)],
                [-0.3, 0.2, za(-0.3)],
            ];
            let mut va = Vec::with_capacity(8);
            for p in top_a {
                va.push(mesh.add_vertex(p[0], p[1], p[2]).unwrap());
            }
            for p in top_a {
                let q = add_scaled(p, na, -0.003);
                va.push(mesh.add_vertex(q[0], q[1], q[2]).unwrap());
            }
            let f_top_a = mesh.add_face(&[va[0], va[1], va[2], va[3]], 0).unwrap();
            mesh.add_tag(f_top_a, tag_a);
            let f_bot_a = mesh.add_face(&[va[4], va[7], va[6], va[5]], 0).unwrap();
            mesh.add_tag(f_bot_a, tag_a);
            mesh.f_role[f_bot_a as usize] = inner_role;
            for w in [
                [va[0], va[4], va[5], va[1]],
                [va[1], va[5], va[6], va[2]],
                [va[2], va[6], va[7], va[3]],
                [va[3], va[7], va[4], va[0]],
            ] {
                let fw = mesh.add_face(&w, 0).unwrap();
                mesh.add_tag(fw, tag_a);
                mesh.f_role[fw as usize] = rim_role;
            }
            // Panel B
            let tag_b = mesh.tag_index("b", true);
            let nb = normalize([-tb, 0.0, 1.0]);
            let top_b = [
                [g, -0.2, zb(g)],
                [0.3, -0.2, zb(0.3)],
                [0.3, 0.2, zb(0.3)],
                [g, 0.2, zb(g)],
            ];
            let mut vb = Vec::with_capacity(8);
            for p in top_b {
                vb.push(mesh.add_vertex(p[0], p[1], p[2]).unwrap());
            }
            for p in top_b {
                let q = add_scaled(p, nb, -0.003);
                vb.push(mesh.add_vertex(q[0], q[1], q[2]).unwrap());
            }
            let f_top_b = mesh.add_face(&[vb[0], vb[1], vb[2], vb[3]], 0).unwrap();
            mesh.add_tag(f_top_b, tag_b);
            let f_bot_b = mesh.add_face(&[vb[4], vb[7], vb[6], vb[5]], 0).unwrap();
            mesh.add_tag(f_bot_b, tag_b);
            mesh.f_role[f_bot_b as usize] = inner_role;
            for w in [
                [vb[0], vb[4], vb[5], vb[1]],
                [vb[1], vb[5], vb[6], vb[2]],
                [vb[2], vb[6], vb[7], vb[3]],
                [vb[3], vb[7], vb[4], vb[0]],
            ] {
                let fw = mesh.add_face(&w, 0).unwrap();
                mesh.add_tag(fw, tag_b);
                mesh.f_role[fw as usize] = rim_role;
            }
            mesh
        };

        let opts = ShutLineOptions {
            table: vec![base_row("D", "a", "b")],
            ..Default::default()
        };
        for degrees in [25.0_f64, 40.0] {
            let rad_half = degrees * std::f64::consts::PI / 360.0;
            let centred = measure_shut_lines(&build_creased(degrees, false, 0.0), &opts, &[])
                .unwrap()
                .rows
                .remove(0);
            assert!(centred.coverage >= 0.98);
            assert!((centred.gap.unwrap().median - 0.0035).abs() < 1e-4);
            assert!(centred.flush.unwrap() < 1e-5);

            let off = measure_shut_lines(&build_creased(degrees, true, 0.0), &opts, &[])
                .unwrap()
                .rows
                .remove(0);
            assert!((off.flush.unwrap() - 0.0035 * rad_half.sin()).abs() < 1e-4);

            let stepped = measure_shut_lines(&build_creased(degrees, false, 0.0005), &opts, &[])
                .unwrap()
                .rows
                .remove(0);
            assert!((stepped.flush.unwrap() - 0.0005 * rad_half.cos()).abs() < 1e-4);
            assert!(stepped.failures.contains(&ShutLineCheck::Flush));
        }
    }

    #[test]
    fn shared_face_error_and_json_roundtrip() {
        let mut mesh = EditMesh::new();
        let v0 = mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = mesh.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = mesh.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v3 = mesh.add_vertex(0.0, 1.0, 0.0).unwrap();
        let f = mesh.add_face(&[v0, v1, v2, v3], 0).unwrap();
        let ta = mesh.tag_index("a", true);
        let tb = mesh.tag_index("b", true);
        mesh.add_tag(f, ta);
        mesh.add_tag(f, tb);
        let err = measure_shut_lines(
            &mesh,
            &ShutLineOptions {
                table: vec![base_row("D", "a", "b")],
                ..Default::default()
            },
            &[],
        )
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.message.contains("share no face"));

        let pair_mesh = make_pair(0.0035, 0.0);
        let opts = ShutLineOptions::from_json(
            r#"{"table":[{"id":"D","parts":["a","b"],"zone":"A","break":{"drawing":"s","item":"b"}}],"step":0.01}"#,
        )
        .unwrap();
        let breaks = PreResolvedBreak::vec_from_json(
            r#"[{"id":"D","viewFrame":{"origin":[0,0,0],"right":[1,0,0],"up":[0,1,0],"forward":[0,0,-1]},"polyline2d":[[0,-0.2],[0,0.2]],"inset":0,"tolerance":0.002}]"#,
        )
        .unwrap();
        let rep = measure_shut_lines(&pair_mesh, &opts, &breaks).unwrap();
        assert!(rep.pass);
        assert!(rep.to_json_with_seams().contains("\"seamPoints\""));
    }
}
