//! Scalar C-ABI WASM exports for Phase 4 Freeform surface analysis, highlight lines,
//! surface deviation, edge/fairness/quality checks, and N-sided fill.
//!
//! Status convention for `-> i32` exports (matching `nurbs.rs` and `brep_ops.rs`):
//! - `0`: succeeded (`rt.last_blob` holds the compact little-endian 8-byte-aligned binary or UTF-8 JSON output)
//! - `1`: domain/validation error (`rt.last_blob` holds structured `BevelError` JSON)
//! - `< 0`: kernel/FFI error (`rt.last_error_*` holds `KernelError`)

use std::fmt::Write as _;

use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::freeform::analysis::{
    curvature_comb, curvature_shading, surface_field, zebra_stripes, AnalysisMeshInput,
    ColoredTriangles, CombOptions, CurvatureComb, CurvatureKind, CurvatureShadingOptions,
    CurvatureShadingResult, SurfaceField, SurfaceFieldOptions, ZebraOptions,
};
use forgeax_modeling_kernel::freeform::deviation::{
    surface_deviation, DeviationCode, DeviationOptions, DeviationPlace, DeviationReport,
    DeviationSide, DeviationTarget,
};
use forgeax_modeling_kernel::freeform::fill::{
    fill_n, fill_quads, FillBoundary, FillEdgeKind, FillOptions, FillResidual, FillResult,
};
use forgeax_modeling_kernel::freeform::highlight::{
    highlight_lines, trace_highlights, HighlightFieldOptions, HighlightLine, HighlightOptions,
    TracedHighlights,
};
use forgeax_modeling_kernel::freeform::quality_check::{
    check_surface_quality, ContinuityEdge, EdgeClassLimitsMap, SurfaceDensity, SurfaceQualityCode,
    SurfaceQualityInput, SurfaceQualityOptions, SurfaceQualityReport, SurfaceQualityThresholds,
};
use forgeax_modeling_kernel::freeform::quality_edge::{
    closest_side_point, curve_fairness, inflection_ranges, isoparm, measure_edge, measure_edge_to,
    CurveFairness, CurvePlace, CurveSpike, EdgeTarget, FairnessOptions, FeatureLine, Worst,
};
use forgeax_modeling_kernel::freeform::types::{
    BevelError, Continuity, Coverage, EdgeClass, EdgeLimits, EdgeResidual, Issue, NamedSurface,
    NurbsCurve, NurbsSurface, PatchInflections, PatchSide, PatchTransition, Point2, SeamSideB,
    SurfaceDirection, SurfaceSeam, TransitionContinuity, TransitionKind, P3,
};

use crate::kernel_status;

// ---- Wire Constants -----------------------------------------------------------------------

const CURVE_FLAG_HAS_WEIGHTS: u32 = 1 << 0;
const CURVE_FLAG_EXPLICIT_WEIGHTS_LEN: u32 = 1 << 1;

const SURFACE_FLAG_HAS_WEIGHTS: u32 = 1 << 0;
const SURFACE_FLAG_EXPLICIT_LENGTHS: u32 = 1 << 1;

const FIELD_FLAG_HAS_NORMALS: u32 = 1 << 0;
const FIELD_FLAG_HAS_DOMAIN_UV: u32 = 1 << 1;
const FIELD_FLAG_HAS_TOLERANCE: u32 = 1 << 2;

const SHADING_FLAG_HAS_RANGE: u32 = 1 << 0;

const ZEBRA_FLAG_HAS_EYE: u32 = 1 << 0;
const ZEBRA_FLAG_HAS_DIRECTION: u32 = 1 << 1;
const ZEBRA_FLAG_HAS_WIDTH: u32 = 1 << 2;
const ZEBRA_FLAG_HAS_ORIENTATION: u32 = 1 << 3;
const ZEBRA_FLAG_HAS_REFINE: u32 = 1 << 4;

const COMB_FLAG_HAS_SAMPLES: u32 = 1 << 0;
const COMB_FLAG_HAS_SCALE: u32 = 1 << 1;

const HIGHLIGHT_MODE_LINES: u32 = 0;
const HIGHLIGHT_MODE_TRACES: u32 = 1;

const HIGHLIGHT_FIELD_REFLECTION: u32 = 0;
const HIGHLIGHT_FIELD_ISOPHOTE: u32 = 1;
const HIGHLIGHT_FIELD_SECTION: u32 = 2;

const HIGHLIGHT_FLAG_HAS_WELD: u32 = 1 << 0;
const HIGHLIGHT_FLAG_HAS_ORIGIN: u32 = 1 << 1;

const DEVIATION_TARGET_POINTS: u32 = 0;
const DEVIATION_TARGET_MESH: u32 = 1;
const DEVIATION_TARGET_SURFACES: u32 = 2;

const DEVIATION_FLAG_HAS_TOLERANCE: u32 = 1 << 0;
const DEVIATION_FLAG_HAS_SAMPLES: u32 = 1 << 1;
const DEVIATION_FLAG_HAS_BANDS: u32 = 1 << 2;

const EDGE_OP_MEASURE_EDGE: u32 = 0;
const EDGE_OP_MEASURE_EDGE_TO: u32 = 1;
const EDGE_OP_ISOPARM: u32 = 2;
const EDGE_OP_CLOSEST_SIDE_POINT: u32 = 3;
const EDGE_OP_INFLECTION_RANGES: u32 = 4;
const EDGE_OP_CURVE_FAIRNESS: u32 = 5;

const EDGE_FLAG_HAS_SAMPLES: u32 = 1 << 0;

const FAIRNESS_FLAG_HAS_SAMPLES: u32 = 1 << 0;
const FAIRNESS_FLAG_HAS_MAX_INFLECTIONS: u32 = 1 << 1;
const FAIRNESS_FLAG_HAS_SPIKE: u32 = 1 << 2;
const FAIRNESS_FLAG_HAS_MAX_CURVATURE_RATE: u32 = 1 << 3;
const FAIRNESS_FLAG_HAS_MAX_RATE_RATIO: u32 = 1 << 4;

const FEATURE_FLAG_HAS_CONTINUITY: u32 = 1 << 0;
const FEATURE_FLAG_HAS_INFLECTIONS: u32 = 1 << 1;

const QUALITY_FLAG_HAS_POSITION: u32 = 1 << 0;
const QUALITY_FLAG_HAS_ANGLE: u32 = 1 << 1;
const QUALITY_FLAG_HAS_CURVATURE: u32 = 1 << 2;
const QUALITY_FLAG_HAS_CURVATURE_FLOOR: u32 = 1 << 3;
const QUALITY_FLAG_HAS_RATE: u32 = 1 << 4;
const QUALITY_FLAG_HAS_CONTINUITY: u32 = 1 << 5;
const QUALITY_FLAG_HAS_ADJACENCY: u32 = 1 << 6;
const QUALITY_FLAG_HAS_REACH: u32 = 1 << 7;
const QUALITY_FLAG_HAS_SAMPLES: u32 = 1 << 8;
const QUALITY_FLAG_HAS_MAX_NET: u32 = 1 << 9;
const QUALITY_FLAG_HAS_ISOPARMS: u32 = 1 << 10;
const QUALITY_FLAG_HAS_HIGHLIGHTS: u32 = 1 << 11;
const QUALITY_FLAG_HAS_CLASS_PRIMARY: u32 = 1 << 12;
const QUALITY_FLAG_HAS_CLASS_BLEND: u32 = 1 << 13;
const QUALITY_FLAG_HAS_CLASS_TRIM: u32 = 1 << 14;

const EDGE_LIMITS_FLAG_POSITION: u32 = 1 << 0;
const EDGE_LIMITS_FLAG_ANGLE: u32 = 1 << 1;
const EDGE_LIMITS_FLAG_CURVATURE_RATIO: u32 = 1 << 2;
const EDGE_LIMITS_FLAG_RATE_RATIO: u32 = 1 << 3;

const NAMED_FLAG_HAS_INFLECTIONS: u32 = 1 << 0;
const NAMED_FLAG_HAS_INFLECTIONS_U: u32 = 1 << 1;
const NAMED_FLAG_HAS_INFLECTIONS_V: u32 = 1 << 2;
const NAMED_FLAG_HAS_TRANSITION: u32 = 1 << 3;
const NAMED_FLAG_HAS_TRANSITION_GAP: u32 = 1 << 4;
const NAMED_FLAG_HAS_CHORD: u32 = 1 << 5;
const NAMED_FLAG_HAS_ANGLE: u32 = 1 << 6;

const SEAM_FLAG_HAS_WELD_AT: u32 = 1 << 0;

const FILL_OP_FILL_N: u32 = 0;
const FILL_OP_FILL_QUADS: u32 = 1;

const FILL_FLAG_HAS_CONTINUITY: u32 = 1 << 0;
const FILL_FLAG_HAS_TOLERANCE: u32 = 1 << 1;
const FILL_FLAG_SPOKES: u32 = 1 << 2;

const FILL_BOUNDARY_SURFACE: u32 = 0;
const FILL_BOUNDARY_CURVE: u32 = 1;
const FILL_BOUNDARY_FLAG_HAS_RANGE: u32 = 1 << 0;

// ---- Low-Level Memory, Error & Binary Codec Helpers ---------------------------------------

#[inline]
unsafe fn read_bytes<'a>(ptr: u32, len: u32) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u8, len as usize)
    }
}

fn malformed(field: &'static str) -> KernelError {
    KernelError::invalid_value(field, "malformed binary payload")
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "\"Infinity\"".to_string()
        } else {
            "\"-Infinity\"".to_string()
        }
    } else {
        "null".to_string()
    }
}

fn fmt_json_p3(p: P3) -> String {
    format!(
        "[{},{},{}]",
        fmt_json_f64(p[0]),
        fmt_json_f64(p[1]),
        fmt_json_f64(p[2])
    )
}

fn serialize_bevel_err(be: &BevelError) -> Vec<u8> {
    let hint = match &be.hint {
        Some(h) => json_escape(h),
        None => "null".to_string(),
    };
    let msg = json_escape(&be.message);
    format!(
        "{{\"code\":{},\"message\":{},\"expected\":{},\"detail\":{},\"hint\":{}}}",
        json_escape(be.code),
        msg,
        msg,
        be.detail_json,
        hint,
    )
    .into_bytes()
}

fn finish_status(res: Result<(i32, Vec<u8>), KernelError>) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let (status, blob) = res?;
        rt.last_blob = blob;
        Ok(status)
    })
}

struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        if end > self.buf.len() {
            return None;
        }
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Some(slice)
    }

    fn align8(&mut self) -> Option<()> {
        let rem = self.pos & 7;
        if rem != 0 {
            self.take(8 - rem)?;
        }
        Some(())
    }

    fn u32(&mut self) -> Option<u32> {
        let b = self.take(4)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn f64(&mut self) -> Option<f64> {
        let b = self.take(8)?;
        Some(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn p3(&mut self) -> Option<P3> {
        Some([self.f64()?, self.f64()?, self.f64()?])
    }

    fn u32_vec(&mut self, count: usize) -> Option<Vec<u32>> {
        let byte_len = count.checked_mul(4)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for c in raw.chunks_exact(4) {
            out.push(u32::from_le_bytes([c[0], c[1], c[2], c[3]]));
        }
        Some(out)
    }

    fn i32_vec(&mut self, count: usize) -> Option<Vec<i32>> {
        let byte_len = count.checked_mul(4)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for c in raw.chunks_exact(4) {
            out.push(i32::from_le_bytes([c[0], c[1], c[2], c[3]]));
        }
        Some(out)
    }

    fn f32_vec(&mut self, count: usize) -> Option<Vec<f32>> {
        let byte_len = count.checked_mul(4)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for c in raw.chunks_exact(4) {
            out.push(f32::from_le_bytes([c[0], c[1], c[2], c[3]]));
        }
        Some(out)
    }

    fn f64_vec(&mut self, count: usize) -> Option<Vec<f64>> {
        let byte_len = count.checked_mul(8)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for c in raw.chunks_exact(8) {
            out.push(f64::from_le_bytes([
                c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7],
            ]));
        }
        Some(out)
    }

    fn p3_vec(&mut self, count: usize) -> Option<Vec<P3>> {
        let byte_len = count.checked_mul(24)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for c in raw.chunks_exact(24) {
            let x = f64::from_le_bytes(c[0..8].try_into().ok()?);
            let y = f64::from_le_bytes(c[8..16].try_into().ok()?);
            let z = f64::from_le_bytes(c[16..24].try_into().ok()?);
            out.push([x, y, z]);
        }
        Some(out)
    }

    fn p2_vec(&mut self, count: usize) -> Option<Vec<Point2>> {
        let byte_len = count.checked_mul(16)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for c in raw.chunks_exact(16) {
            let x = f64::from_le_bytes(c[0..8].try_into().ok()?);
            let y = f64::from_le_bytes(c[8..16].try_into().ok()?);
            out.push([x, y]);
        }
        Some(out)
    }

    fn utf8_str(&mut self) -> Option<String> {
        let len = self.u32()? as usize;
        let raw = self.take(len)?;
        let s = std::str::from_utf8(raw).ok()?.to_string();
        self.align8()?;
        Some(s)
    }
}

struct BinWriter {
    buf: Vec<u8>,
}

impl BinWriter {
    fn with_capacity(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
        }
    }

    fn align8(&mut self) {
        let rem = self.buf.len() & 7;
        if rem != 0 {
            self.buf.resize(self.buf.len() + (8 - rem), 0);
        }
    }

    fn push_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_i32_slice(&mut self, s: &[i32]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn push_u32_slice(&mut self, s: &[u32]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn push_f32_slice(&mut self, s: &[f32]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn push_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_f64_slice(&mut self, s: &[f64]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn push_p3(&mut self, p: P3) {
        self.push_f64(p[0]);
        self.push_f64(p[1]);
        self.push_f64(p[2]);
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

// ---- Shared Compact NURBS Curve / Surface Wire Codecs (byte-identical to nurbs.rs) --------

fn curve_encoded_bytes(curve: &NurbsCurve) -> usize {
    let n_pts = curve.points.len();
    let w_bytes = curve.weights.as_ref().map_or(0, |ws| {
        if ws.len() == n_pts {
            ws.len() * 8
        } else {
            8 + ws.len() * 8
        }
    });
    16 + n_pts * 24 + w_bytes + curve.knots.len() * 8
}

fn write_curve(w: &mut BinWriter, curve: &NurbsCurve) {
    let n_pts = curve.points.len();
    let mut flags = 0u32;
    if let Some(ws) = &curve.weights {
        flags |= CURVE_FLAG_HAS_WEIGHTS;
        if ws.len() != n_pts {
            flags |= CURVE_FLAG_EXPLICIT_WEIGHTS_LEN;
        }
    }
    w.push_u32(curve.degree as u32);
    w.push_u32(n_pts as u32);
    w.push_u32(curve.knots.len() as u32);
    w.push_u32(flags);
    for &p in &curve.points {
        w.push_p3(p);
    }
    if let Some(ws) = &curve.weights {
        if (flags & CURVE_FLAG_EXPLICIT_WEIGHTS_LEN) != 0 {
            w.push_u32(ws.len() as u32);
            w.push_u32(0);
        }
        w.push_f64_slice(ws);
    }
    w.push_f64_slice(&curve.knots);
}

fn decode_curve(r: &mut BinReader<'_>) -> Option<NurbsCurve> {
    let degree = r.u32()? as usize;
    let n_pts = r.u32()? as usize;
    let n_knots = r.u32()? as usize;
    let flags = r.u32()?;
    let points = r.p3_vec(n_pts)?;
    let weights = if (flags & CURVE_FLAG_HAS_WEIGHTS) != 0 {
        let n_weights = if (flags & CURVE_FLAG_EXPLICIT_WEIGHTS_LEN) != 0 {
            let nw = r.u32()? as usize;
            let _pad = r.u32()?;
            nw
        } else {
            n_pts
        };
        Some(r.f64_vec(n_weights)?)
    } else {
        None
    };
    let knots = r.f64_vec(n_knots)?;
    Some(NurbsCurve {
        degree,
        points,
        weights,
        knots,
    })
}

fn surface_encoded_bytes(s: &NurbsSurface) -> usize {
    let expected = s.nu.saturating_mul(s.nv);
    let explicit = s.points.len() != expected
        || s.weights.as_ref().is_some_and(|ws| ws.len() != expected);
    let extra_hdr = if explicit { 8 } else { 0 };
    let w_bytes = s.weights.as_ref().map_or(0, |ws| ws.len() * 8);
    32 + extra_hdr + s.points.len() * 24 + w_bytes + (s.knots_u.len() + s.knots_v.len()) * 8
}

fn write_surface(w: &mut BinWriter, s: &NurbsSurface) {
    let expected = s.nu.saturating_mul(s.nv);
    let explicit = s.points.len() != expected
        || s.weights.as_ref().is_some_and(|ws| ws.len() != expected);
    let mut flags = 0u32;
    if s.weights.is_some() {
        flags |= SURFACE_FLAG_HAS_WEIGHTS;
    }
    if explicit {
        flags |= SURFACE_FLAG_EXPLICIT_LENGTHS;
    }
    w.push_u32(s.degree_u as u32);
    w.push_u32(s.degree_v as u32);
    w.push_u32(s.nu as u32);
    w.push_u32(s.nv as u32);
    w.push_u32(s.knots_u.len() as u32);
    w.push_u32(s.knots_v.len() as u32);
    w.push_u32(flags);
    w.push_u32(0);
    if explicit {
        w.push_u32(s.points.len() as u32);
        w.push_u32(s.weights.as_ref().map_or(0, Vec::len) as u32);
    }
    for &p in &s.points {
        w.push_p3(p);
    }
    if let Some(ws) = &s.weights {
        w.push_f64_slice(ws);
    }
    w.push_f64_slice(&s.knots_u);
    w.push_f64_slice(&s.knots_v);
}

fn decode_surface(r: &mut BinReader<'_>) -> Option<NurbsSurface> {
    let degree_u = r.u32()? as usize;
    let degree_v = r.u32()? as usize;
    let nu = r.u32()? as usize;
    let nv = r.u32()? as usize;
    let n_ku = r.u32()? as usize;
    let n_kv = r.u32()? as usize;
    let flags = r.u32()?;
    let _pad = r.u32()?;
    let (n_pts, n_weights) = if (flags & SURFACE_FLAG_EXPLICIT_LENGTHS) != 0 {
        (r.u32()? as usize, r.u32()? as usize)
    } else {
        let prod = nu.checked_mul(nv)?;
        (prod, prod)
    };
    let points = r.p3_vec(n_pts)?;
    let weights = if (flags & SURFACE_FLAG_HAS_WEIGHTS) != 0 {
        Some(r.f64_vec(n_weights)?)
    } else {
        None
    };
    let knots_u = r.f64_vec(n_ku)?;
    let knots_v = r.f64_vec(n_kv)?;
    Some(NurbsSurface {
        degree_u,
        degree_v,
        nu,
        nv,
        points,
        weights,
        knots_u,
        knots_v,
    })
}

fn decode_surfaces(r: &mut BinReader<'_>, count: usize) -> Option<Vec<NurbsSurface>> {
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        out.push(decode_surface(r)?);
    }
    Some(out)
}

fn surface_eval_safe(s: &NurbsSurface) -> Result<(), KernelError> {
    let count = s
        .nu
        .checked_mul(s.nv)
        .ok_or_else(|| malformed("surface"))?;
    if s.degree_u < 1
        || s.degree_v < 1
        || s.nu < s.degree_u + 1
        || s.nv < s.degree_v + 1
        || s.points.len() != count
        || s.knots_u.len() != s.nu + s.degree_u + 1
        || s.knots_v.len() != s.nv + s.degree_v + 1
        || s.weights.as_ref().is_some_and(|ws| ws.len() != count)
    {
        return Err(KernelError::invalid_value(
            "surface",
            "surface dimensions do not satisfy degree/knot/weight bounds",
        ));
    }
    Ok(())
}

fn decode_dir(v: u32) -> Result<SurfaceDirection, KernelError> {
    match v {
        0 => Ok(SurfaceDirection::U),
        1 => Ok(SurfaceDirection::V),
        _ => Err(KernelError::invalid_value("dir", "expected 0 (u) or 1 (v)")),
    }
}

fn decode_side(v: u32) -> Result<PatchSide, KernelError> {
    match v {
        0 => Ok(PatchSide::U0),
        1 => Ok(PatchSide::U1),
        2 => Ok(PatchSide::V0),
        3 => Ok(PatchSide::V1),
        _ => Err(KernelError::invalid_value(
            "side",
            "expected 0 (u0), 1 (u1), 2 (v0), or 3 (v1)",
        )),
    }
}

fn decode_continuity(v: u32) -> Result<Continuity, KernelError> {
    match v {
        0 => Ok(Continuity::G0),
        1 => Ok(Continuity::G1),
        2 => Ok(Continuity::G2),
        3 => Ok(Continuity::G3),
        _ => Err(KernelError::invalid_value(
            "continuity",
            "expected 0 (G0), 1 (G1), 2 (G2), or 3 (G3)",
        )),
    }
}

// ---- Shared Domain Packet Codecs ----------------------------------------------------------

fn encode_surface_field(field: &SurfaceField) -> Vec<u8> {
    let v_count = field.gaussian.len();
    let i_count = field.indices.len();
    let cap = 16 + v_count * 10 * 8 + ((v_count * 4 + 7) & !7) + ((i_count * 4 + 7) & !7);
    let mut w = BinWriter::with_capacity(cap);
    w.push_u32(v_count as u32);
    w.push_u32(i_count as u32);
    w.push_u32(field.exact_vertices as u32);
    w.push_u32(0);
    w.push_f64_slice(&field.positions);
    w.push_f64_slice(&field.normals);
    w.push_f64_slice(&field.gaussian);
    w.push_f64_slice(&field.mean);
    w.push_f64_slice(&field.parameters);
    w.push_i32_slice(&field.patch);
    w.align8();
    w.push_u32_slice(&field.indices);
    w.align8();
    w.finish()
}

fn decode_surface_field(r: &mut BinReader<'_>) -> Result<SurfaceField, KernelError> {
    let v_count = r.u32().ok_or_else(|| malformed("field"))? as usize;
    let i_count = r.u32().ok_or_else(|| malformed("field"))? as usize;
    let exact_vertices = r.u32().ok_or_else(|| malformed("field"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("field"))?;
    let pos_len = v_count.checked_mul(3).ok_or_else(|| malformed("field"))?;
    let uv_len = v_count.checked_mul(2).ok_or_else(|| malformed("field"))?;
    let positions = r.f64_vec(pos_len).ok_or_else(|| malformed("field"))?;
    let normals = r.f64_vec(pos_len).ok_or_else(|| malformed("field"))?;
    let gaussian = r.f64_vec(v_count).ok_or_else(|| malformed("field"))?;
    let mean = r.f64_vec(v_count).ok_or_else(|| malformed("field"))?;
    let parameters = r.f64_vec(uv_len).ok_or_else(|| malformed("field"))?;
    let patch = r.i32_vec(v_count).ok_or_else(|| malformed("field"))?;
    r.align8().ok_or_else(|| malformed("field"))?;
    let indices = r.u32_vec(i_count).ok_or_else(|| malformed("field"))?;
    r.align8().ok_or_else(|| malformed("field"))?;
    for &idx in &indices {
        if (idx as usize) >= v_count {
            return Err(KernelError::invalid_value(
                "indices",
                "surface field index exceeds vertex count",
            ));
        }
    }
    Ok(SurfaceField {
        positions,
        normals,
        indices,
        gaussian,
        mean,
        patch,
        parameters,
        exact_vertices,
    })
}

fn decode_zebra_options(r: &mut BinReader<'_>) -> Option<ZebraOptions> {
    let flags = r.u32()?;
    let refine = r.u32()? as usize;
    let eye = r.p3()?;
    let direction = r.p3()?;
    let right = r.p3()?;
    let up = r.p3()?;
    let width = r.f64()?;
    let orientation = r.f64()?;
    Some(ZebraOptions {
        eye: if (flags & ZEBRA_FLAG_HAS_EYE) != 0 {
            Some(eye)
        } else {
            None
        },
        direction: if (flags & ZEBRA_FLAG_HAS_DIRECTION) != 0 {
            Some(direction)
        } else {
            None
        },
        right,
        up,
        width: if (flags & ZEBRA_FLAG_HAS_WIDTH) != 0 {
            Some(width)
        } else {
            None
        },
        orientation: if (flags & ZEBRA_FLAG_HAS_ORIENTATION) != 0 {
            Some(orientation)
        } else {
            None
        },
        refine: if (flags & ZEBRA_FLAG_HAS_REFINE) != 0 {
            Some(refine)
        } else {
            None
        },
    })
}

fn decode_highlight_options(r: &mut BinReader<'_>) -> Result<HighlightOptions, KernelError> {
    let kind = r.u32().ok_or_else(|| malformed("highlights"))?;
    let flags = r.u32().ok_or_else(|| malformed("highlights"))?;
    let weld_val = r.f64().ok_or_else(|| malformed("highlights"))?;
    let weld = if (flags & HIGHLIGHT_FLAG_HAS_WELD) != 0 {
        Some(weld_val)
    } else {
        None
    };
    let field = match kind {
        HIGHLIGHT_FIELD_REFLECTION => {
            let z = decode_zebra_options(r).ok_or_else(|| malformed("highlights"))?;
            HighlightFieldOptions::Reflection(z)
        }
        HIGHLIGHT_FIELD_ISOPHOTE => {
            let direction = r.p3().ok_or_else(|| malformed("highlights"))?;
            let step = r.f64().ok_or_else(|| malformed("highlights"))?;
            HighlightFieldOptions::Isophote { direction, step }
        }
        HIGHLIGHT_FIELD_SECTION => {
            let normal = r.p3().ok_or_else(|| malformed("highlights"))?;
            let step = r.f64().ok_or_else(|| malformed("highlights"))?;
            let origin_val = r.f64().ok_or_else(|| malformed("highlights"))?;
            let origin = if (flags & HIGHLIGHT_FLAG_HAS_ORIGIN) != 0 {
                Some(origin_val)
            } else {
                None
            };
            HighlightFieldOptions::Section {
                normal,
                step,
                origin,
            }
        }
        _ => {
            return Err(KernelError::invalid_value(
                "field",
                "unknown highlight field kind",
            ));
        }
    };
    Ok(HighlightOptions { field, weld })
}

fn decode_fairness_options(r: &mut BinReader<'_>) -> Option<FairnessOptions> {
    let flags = r.u32()?;
    let samples = r.u32()? as usize;
    let max_inflections = r.u32()? as usize;
    let _pad = r.u32()?;
    let spike = r.f64()?;
    let max_curvature_rate = r.f64()?;
    let max_rate_ratio = r.f64()?;
    Some(FairnessOptions {
        samples: if (flags & FAIRNESS_FLAG_HAS_SAMPLES) != 0 {
            Some(samples)
        } else {
            None
        },
        max_inflections: if (flags & FAIRNESS_FLAG_HAS_MAX_INFLECTIONS) != 0 {
            Some(max_inflections)
        } else {
            None
        },
        spike: if (flags & FAIRNESS_FLAG_HAS_SPIKE) != 0 {
            Some(spike)
        } else {
            None
        },
        max_curvature_rate: if (flags & FAIRNESS_FLAG_HAS_MAX_CURVATURE_RATE) != 0 {
            Some(max_curvature_rate)
        } else {
            None
        },
        max_rate_ratio: if (flags & FAIRNESS_FLAG_HAS_MAX_RATE_RATIO) != 0 {
            Some(max_rate_ratio)
        } else {
            None
        },
    })
}

fn decode_feature_line(r: &mut BinReader<'_>) -> Result<FeatureLine, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed("featureLine"))?;
    let cont_u32 = r.u32().ok_or_else(|| malformed("featureLine"))?;
    let range_count = r.u32().ok_or_else(|| malformed("featureLine"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("featureLine"))?;
    let name = r.utf8_str().ok_or_else(|| malformed("featureLine"))?;
    let continuity = if (flags & FEATURE_FLAG_HAS_CONTINUITY) != 0 {
        Some(decode_continuity(cont_u32)?)
    } else {
        None
    };
    let inflections = if (flags & FEATURE_FLAG_HAS_INFLECTIONS) != 0 {
        let mut ranges = Vec::with_capacity(range_count);
        for _ in 0..range_count {
            let a = r.f64().ok_or_else(|| malformed("featureLine"))?;
            let b = r.f64().ok_or_else(|| malformed("featureLine"))?;
            ranges.push([a, b]);
        }
        Some(ranges)
    } else {
        None
    };
    let curve = decode_curve(r).ok_or_else(|| malformed("featureLine"))?;
    Ok(FeatureLine {
        name,
        curve,
        continuity,
        inflections,
    })
}

fn decode_edge_limits(r: &mut BinReader<'_>) -> Option<EdgeLimits> {
    let flags = r.u32()?;
    let _pad = r.u32()?;
    let position = r.f64()?;
    let angle = r.f64()?;
    let curvature_ratio = r.f64()?;
    let rate_ratio = r.f64()?;
    Some(EdgeLimits {
        position: if (flags & EDGE_LIMITS_FLAG_POSITION) != 0 {
            Some(position)
        } else {
            None
        },
        angle: if (flags & EDGE_LIMITS_FLAG_ANGLE) != 0 {
            Some(angle)
        } else {
            None
        },
        curvature_ratio: if (flags & EDGE_LIMITS_FLAG_CURVATURE_RATIO) != 0 {
            Some(curvature_ratio)
        } else {
            None
        },
        rate_ratio: if (flags & EDGE_LIMITS_FLAG_RATE_RATIO) != 0 {
            Some(rate_ratio)
        } else {
            None
        },
    })
}

fn decode_seam(r: &mut BinReader<'_>) -> Result<SurfaceSeam, KernelError> {
    let side_a_u32 = r.u32().ok_or_else(|| malformed("seam"))?;
    let side_b_kind = r.u32().ok_or_else(|| malformed("seam"))?;
    let side_b_trim = r.u32().ok_or_else(|| malformed("seam"))? as usize;
    let flags = r.u32().ok_or_else(|| malformed("seam"))?;
    let gap = r.f64().ok_or_else(|| malformed("seam"))?;
    let weld_move = r.f64().ok_or_else(|| malformed("seam"))?;
    let weld_at_pt = r.p3().ok_or_else(|| malformed("seam"))?;
    let a = r.utf8_str().ok_or_else(|| malformed("seam"))?;
    let b = r.utf8_str().ok_or_else(|| malformed("seam"))?;
    let side_a = decode_side(side_a_u32)?;
    let side_b = if side_b_kind == 4 {
        SeamSideB::Trim(side_b_trim)
    } else {
        SeamSideB::Side(decode_side(side_b_kind)?)
    };
    Ok(SurfaceSeam {
        a,
        side_a,
        b,
        side_b,
        gap,
        weld_move,
        weld_at: if (flags & SEAM_FLAG_HAS_WELD_AT) != 0 {
            Some(weld_at_pt)
        } else {
            None
        },
    })
}

fn decode_named_surface(r: &mut BinReader<'_>) -> Result<NamedSurface, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed("namedSurface"))?;
    let inf_u = r.u32().ok_or_else(|| malformed("namedSurface"))? as usize;
    let inf_v = r.u32().ok_or_else(|| malformed("namedSurface"))? as usize;
    let tr_packed = r.u32().ok_or_else(|| malformed("namedSurface"))?;
    let trim_count = r.u32().ok_or_else(|| malformed("namedSurface"))? as usize;
    let seam_count = r.u32().ok_or_else(|| malformed("namedSurface"))? as usize;
    let tr_gap = r.f64().ok_or_else(|| malformed("namedSurface"))?;
    let chord = r.f64().ok_or_else(|| malformed("namedSurface"))?;
    let angle = r.f64().ok_or_else(|| malformed("namedSurface"))?;
    let name = r.utf8_str().ok_or_else(|| malformed("namedSurface"))?;
    let surface = decode_surface(r).ok_or_else(|| malformed("namedSurface"))?;

    let inflections = if (flags & NAMED_FLAG_HAS_INFLECTIONS) != 0 {
        Some(PatchInflections {
            u: if (flags & NAMED_FLAG_HAS_INFLECTIONS_U) != 0 {
                Some(inf_u)
            } else {
                None
            },
            v: if (flags & NAMED_FLAG_HAS_INFLECTIONS_V) != 0 {
                Some(inf_v)
            } else {
                None
            },
        })
    } else {
        None
    };

    let transition = if (flags & NAMED_FLAG_HAS_TRANSITION) != 0 {
        let kind = match tr_packed & 0xffff {
            0 => TransitionKind::Blend,
            1 => TransitionKind::Corner,
            _ => {
                return Err(KernelError::invalid_value(
                    "transition.kind",
                    "expected 0 (blend) or 1 (corner)",
                ));
            }
        };
        let continuity = match tr_packed >> 16 {
            0 => TransitionContinuity::G1,
            1 => TransitionContinuity::G2,
            _ => {
                return Err(KernelError::invalid_value(
                    "transition.continuity",
                    "expected 0 (G1) or 1 (G2)",
                ));
            }
        };
        Some(PatchTransition {
            kind,
            continuity,
            gap: if (flags & NAMED_FLAG_HAS_TRANSITION_GAP) != 0 {
                Some(tr_gap)
            } else {
                None
            },
        })
    } else {
        None
    };

    let mut trims = Vec::with_capacity(trim_count);
    for _ in 0..trim_count {
        let pt_count = r.u32().ok_or_else(|| malformed("trims"))? as usize;
        let _pad = r.u32().ok_or_else(|| malformed("trims"))?;
        trims.push(r.p2_vec(pt_count).ok_or_else(|| malformed("trims"))?);
    }

    let mut seams = Vec::with_capacity(seam_count);
    for _ in 0..seam_count {
        seams.push(decode_seam(r)?);
    }

    Ok(NamedSurface {
        name,
        surface,
        inflections,
        transition,
        trims,
        seams,
        chord: if (flags & NAMED_FLAG_HAS_CHORD) != 0 {
            Some(chord)
        } else {
            None
        },
        angle: if (flags & NAMED_FLAG_HAS_ANGLE) != 0 {
            Some(angle)
        } else {
            None
        },
    })
}

fn encode_edge_residual(r: &EdgeResidual) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(56);
    w.push_f64(r.gap);
    w.push_f64(r.angle);
    w.push_f64(r.curvature);
    w.push_f64(r.curvature_ratio);
    w.push_f64(r.rate);
    w.push_f64(r.rate_ratio);
    w.push_f64(r.samples as f64);
    w.finish()
}

fn encode_curvature_shading(res: &CurvatureShadingResult) -> Vec<u8> {
    let cap = 16 + res.positions.len() * 4 + res.colors.len() * 4;
    let mut w = BinWriter::with_capacity(cap);
    w.push_u32(res.triangles as u32);
    w.push_u32(match res.kind {
        CurvatureKind::Gaussian => 0,
        CurvatureKind::Mean => 1,
    });
    w.push_f64(res.range);
    w.push_f32_slice(&res.positions);
    w.push_f32_slice(&res.colors);
    w.finish()
}

fn encode_colored_triangles(tri: &ColoredTriangles) -> Vec<u8> {
    let cap = 8 + tri.positions.len() * 4 + tri.colors.len() * 4;
    let mut w = BinWriter::with_capacity(cap);
    w.push_u32(tri.triangles as u32);
    w.push_u32(0);
    w.push_f32_slice(&tri.positions);
    w.push_f32_slice(&tri.colors);
    w.finish()
}

fn encode_curvature_comb(comb: &CurvatureComb) -> Vec<u8> {
    let cap = 24 + comb.positions.len() * 4 + comb.colors.len() * 4;
    let mut w = BinWriter::with_capacity(cap);
    w.push_u32(comb.positions.len() as u32);
    w.push_u32(comb.colors.len() as u32);
    w.push_f64(comb.scale);
    w.push_f64(comb.max_curvature);
    w.push_f32_slice(&comb.positions);
    w.push_f32_slice(&comb.colors);
    w.finish()
}

fn encode_highlight_lines(lines: &[HighlightLine]) -> Vec<u8> {
    let mut cap = 8usize;
    for l in lines {
        cap += 16 + ((l.patches.len() * 4 + 7) & !7) + curve_encoded_bytes(&l.curve);
    }
    let mut w = BinWriter::with_capacity(cap);
    w.push_u32(lines.len() as u32);
    w.push_u32(0);
    for l in lines {
        w.push_f64(l.level);
        w.push_u32(l.patches.len() as u32);
        w.push_u32(0);
        for &p in &l.patches {
            w.push_u32(p as u32);
        }
        w.align8();
        write_curve(&mut w, &l.curve);
    }
    w.finish()
}

fn encode_traced_highlights(traced: &TracedHighlights) -> Vec<u8> {
    let mut cap = 32usize;
    for t in &traced.traces {
        cap += 16 + t.points.len() * 72;
    }
    let mut w = BinWriter::with_capacity(cap);
    w.push_u32(traced.traces.len() as u32);
    w.push_u32(0);
    w.push_f64(traced.step);
    w.push_f64(traced.origin);
    w.push_f64(traced.diagonal);
    for t in &traced.traces {
        w.push_f64(t.level as f64);
        w.push_u32(t.points.len() as u32);
        w.push_u32(0);
        for pt in &t.points {
            w.push_p3(pt.p);
            w.push_p3(pt.n);
            w.push_f64(pt.u);
            w.push_f64(pt.v);
            w.push_u32(pt.patch as u32);
            w.push_u32(u32::from(pt.side));
        }
    }
    w.finish()
}

fn encode_fill_result(res: &FillResult) -> Vec<u8> {
    let mut cap = 16 + res.residual.len() * 64;
    for p in &res.patches {
        cap += surface_encoded_bytes(p);
    }
    let mut w = BinWriter::with_capacity(cap);
    w.push_u32(res.patches.len() as u32);
    w.push_u32(res.residual.len() as u32);
    w.push_f64(res.normal_spread);
    for r in &res.residual {
        write_fill_residual(&mut w, r);
    }
    for p in &res.patches {
        write_surface(&mut w, p);
    }
    w.finish()
}

fn write_fill_residual(w: &mut BinWriter, r: &FillResidual) {
    w.push_u32(match r.edge {
        FillEdgeKind::Side => 0,
        FillEdgeKind::Spoke => 1,
    });
    w.push_u32(r.index as u32);
    w.push_f64(r.gap);
    w.push_f64(r.angle);
    w.push_f64(r.curvature);
    w.push_f64(r.curvature_ratio);
    w.push_f64(r.rate);
    w.push_f64(r.rate_ratio);
    w.push_f64(r.samples as f64);
}

// ---- JSON Report Serializers (DeviationReport, CurveFairness, SurfaceQualityReport) -------

fn fmt_deviation_place(p: &DeviationPlace) -> String {
    format!(
        "{{\"point\":{},\"onSurface\":{},\"patch\":{},\"u\":{},\"v\":{},\"distance\":{}}}",
        fmt_json_p3(p.point),
        fmt_json_p3(p.on_surface),
        p.patch,
        fmt_json_f64(p.u),
        fmt_json_f64(p.v),
        fmt_json_f64(p.distance),
    )
}

fn fmt_deviation_side(s: &DeviationSide) -> String {
    let mut bands = String::from("[");
    for (i, b) in s.bands.iter().enumerate() {
        if i > 0 {
            bands.push(',');
        }
        let _ = write!(
            bands,
            "{{\"limit\":{},\"share\":{}}}",
            fmt_json_f64(b.limit),
            fmt_json_f64(b.share)
        );
    }
    bands.push(']');
    format!(
        "{{\"count\":{},\"max\":{},\"mean\":{},\"rms\":{},\"p95\":{},\"signed\":[{},{}],\"worst\":{},\"bands\":{}}}",
        s.count,
        fmt_json_f64(s.max),
        fmt_json_f64(s.mean),
        fmt_json_f64(s.rms),
        fmt_json_f64(s.p95),
        fmt_json_f64(s.signed[0]),
        fmt_json_f64(s.signed[1]),
        fmt_deviation_place(&s.worst),
        bands,
    )
}

fn fmt_issues<C>(issues: &[Issue<C>], code_str: fn(C) -> &'static str) -> String
where
    C: Copy,
{
    let mut out = String::from("[");
    for (i, issue) in issues.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(
            out,
            "{{\"code\":{},\"severity\":{},\"detail\":{}}}",
            json_escape(code_str(issue.code)),
            json_escape(issue.severity.as_str()),
            issue.detail_json,
        );
    }
    out.push(']');
    out
}

fn serialize_deviation_report(report: &DeviationReport) -> Vec<u8> {
    let mut out = String::with_capacity(512);
    let _ = write!(
        out,
        "{{\"pass\":{},\"tolerance\":{},\"toSurfaces\":{}",
        report.pass,
        fmt_json_f64(report.tolerance),
        fmt_deviation_side(&report.to_surfaces),
    );
    if let Some(ref rev) = report.to_target {
        let _ = write!(out, ",\"toTarget\":{}", fmt_deviation_side(rev));
    }
    let _ = write!(
        out,
        ",\"issues\":{}}}",
        fmt_issues(&report.issues, DeviationCode::as_str),
    );
    out.into_bytes()
}

fn fmt_curve_place(p: &CurvePlace) -> String {
    format!(
        "{{\"t\":{},\"point\":{}}}",
        fmt_json_f64(p.t),
        fmt_json_p3(p.point)
    )
}

fn fmt_curve_places(ps: &[CurvePlace]) -> String {
    let mut out = String::from("[");
    for (i, p) in ps.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&fmt_curve_place(p));
    }
    out.push(']');
    out
}

fn fmt_curve_spikes(ss: &[CurveSpike]) -> String {
    let mut out = String::from("[");
    for (i, s) in ss.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(
            out,
            "{{\"t\":{},\"point\":{},\"curvature\":{},\"prominence\":{}}}",
            fmt_json_f64(s.t),
            fmt_json_p3(s.point),
            fmt_json_f64(s.curvature),
            fmt_json_f64(s.prominence),
        );
    }
    out.push(']');
    out
}

fn fmt_curve_fairness(f: &CurveFairness) -> String {
    format!(
        "{{\"name\":{},\"length\":{},\"maxCurvature\":{},\"inflections\":{},\"designed\":{},\"spikes\":{},\"curvatureRate\":{},\"rateRatio\":{},\"rateAt\":{},\"pass\":{}}}",
        json_escape(&f.name),
        fmt_json_f64(f.length),
        fmt_json_f64(f.max_curvature),
        fmt_curve_places(&f.inflections),
        fmt_curve_places(&f.designed),
        fmt_curve_spikes(&f.spikes),
        fmt_json_f64(f.curvature_rate),
        fmt_json_f64(f.rate_ratio),
        fmt_curve_place(&f.rate_at),
        f.pass,
    )
}

fn fmt_worst(w: &Worst) -> String {
    format!(
        "{{\"value\":{},\"t\":{},\"point\":{}}}",
        fmt_json_f64(w.value),
        fmt_json_f64(w.t),
        fmt_json_p3(w.point),
    )
}

fn fmt_edge_limits(lim: &EdgeLimits) -> String {
    let mut out = String::from("{");
    let mut first = true;
    let mut push_opt = |k: &str, v: Option<f64>| {
        if let Some(val) = v {
            if !first {
                out.push(',');
            }
            first = false;
            let _ = write!(out, "\"{k}\":{}", fmt_json_f64(val));
        }
    };
    push_opt("position", lim.position);
    push_opt("angle", lim.angle);
    push_opt("curvatureRatio", lim.curvature_ratio);
    push_opt("rateRatio", lim.rate_ratio);
    out.push('}');
    out
}

fn fmt_classes_map(map: &EdgeClassLimitsMap) -> String {
    let mut out = String::from("{");
    let mut first = true;
    for cls in [EdgeClass::Primary, EdgeClass::Blend, EdgeClass::Trim] {
        if let Some(lim) = map.get(cls) {
            if !first {
                out.push(',');
            }
            first = false;
            let _ = write!(out, "\"{}\":{}", cls.as_str(), fmt_edge_limits(&lim));
        }
    }
    out.push('}');
    out
}

fn fmt_quality_thresholds(t: &SurfaceQualityThresholds) -> String {
    let mut out = String::with_capacity(256);
    let _ = write!(
        out,
        "{{\"position\":{},\"angle\":{}",
        fmt_json_f64(t.position),
        fmt_json_f64(t.angle),
    );
    if let Some(c) = t.curvature {
        let _ = write!(out, ",\"curvature\":{}", fmt_json_f64(c));
    }
    let _ = write!(
        out,
        ",\"rate\":{},\"classes\":{},\"continuity\":{},\"adjacency\":{},\"reach\":{},\"maxNet\":[{},{}],\"maxInflections\":{},\"spike\":{}",
        fmt_json_f64(t.rate),
        fmt_classes_map(&t.classes),
        json_escape(t.continuity.as_str()),
        fmt_json_f64(t.adjacency),
        fmt_json_f64(t.reach),
        t.max_net[0],
        t.max_net[1],
        t.max_inflections,
        fmt_json_f64(t.spike),
    );
    if let Some(mcr) = t.max_curvature_rate {
        let _ = write!(out, ",\"maxCurvatureRate\":{}", fmt_json_f64(mcr));
    }
    let _ = write!(out, ",\"maxRateRatio\":{}}}", fmt_json_f64(t.max_rate_ratio));
    out
}

fn fmt_surface_density(d: &SurfaceDensity) -> String {
    format!(
        "{{\"name\":{},\"net\":[{},{}],\"pass\":{}}}",
        json_escape(&d.name),
        d.net[0],
        d.net[1],
        d.pass,
    )
}

fn fmt_continuity_edge(e: &ContinuityEdge) -> String {
    let mut out = String::with_capacity(256);
    let _ = write!(
        out,
        "{{\"a\":{},\"sideA\":{}",
        json_escape(&e.a),
        json_escape(e.side_a.as_str()),
    );
    if let Some(t) = e.trim {
        let _ = write!(out, ",\"trim\":{t}");
    }
    let _ = write!(
        out,
        ",\"b\":{},\"sideB\":{},\"range\":[{},{}],\"samples\":{},\"skipped\":{},\"gap\":{},\"angle\":{},\"curvature\":{},\"rate\":{},\"class\":{},\"achieved\":{},\"required\":{}",
        json_escape(&e.b),
        json_escape(e.side_b.as_str()),
        fmt_json_f64(e.range[0]),
        fmt_json_f64(e.range[1]),
        e.samples,
        e.skipped,
        fmt_worst(&e.gap),
        fmt_worst(&e.angle),
        fmt_worst(&e.curvature),
        fmt_worst(&e.rate),
        json_escape(e.class.as_str()),
        json_escape(e.achieved.as_str()),
        json_escape(e.required.as_str()),
    );
    if let Some(ref feat) = e.feature {
        let _ = write!(out, ",\"feature\":{}", json_escape(feat));
    }
    let _ = write!(
        out,
        ",\"designedBreak\":{},\"pass\":{}}}",
        e.designed_break, e.pass,
    );
    out
}

fn fmt_coverage(cov: &Coverage<SurfaceQualityCode>) -> String {
    let mut checked = String::from("[");
    for (i, c) in cov.checked.iter().enumerate() {
        if i > 0 {
            checked.push(',');
        }
        let _ = write!(
            checked,
            "{{\"code\":{},\"subjects\":{}}}",
            json_escape(c.code.as_str()),
            c.subjects,
        );
    }
    checked.push(']');

    let mut unchecked = String::from("[");
    for (i, u) in cov.unchecked.iter().enumerate() {
        if i > 0 {
            unchecked.push(',');
        }
        let mut sample = String::from("[");
        for (j, s) in u.sample.iter().enumerate() {
            if j > 0 {
                sample.push(',');
            }
            sample.push_str(&json_escape(s));
        }
        sample.push(']');
        let _ = write!(
            unchecked,
            "{{\"code\":{},\"reason\":{},\"subjects\":{},\"sample\":{}}}",
            json_escape(u.code.as_str()),
            json_escape(u.reason.as_str()),
            u.subjects,
            sample,
        );
    }
    unchecked.push(']');
    format!("{{\"checked\":{checked},\"unchecked\":{unchecked}}}")
}

fn serialize_quality_report(report: &SurfaceQualityReport) -> Vec<u8> {
    let mut surfaces = String::from("[");
    for (i, d) in report.surfaces.iter().enumerate() {
        if i > 0 {
            surfaces.push(',');
        }
        surfaces.push_str(&fmt_surface_density(d));
    }
    surfaces.push(']');

    let mut edges = String::from("[");
    for (i, e) in report.edges.iter().enumerate() {
        if i > 0 {
            edges.push(',');
        }
        edges.push_str(&fmt_continuity_edge(e));
    }
    edges.push(']');

    let mut curves = String::from("[");
    for (i, c) in report.curves.iter().enumerate() {
        if i > 0 {
            curves.push(',');
        }
        curves.push_str(&fmt_curve_fairness(c));
    }
    curves.push(']');

    format!(
        "{{\"pass\":{},\"thresholds\":{},\"surfaces\":{surfaces},\"edges\":{edges},\"curves\":{curves},\"issues\":{},\"coverage\":{}}}",
        report.pass,
        fmt_quality_thresholds(&report.thresholds),
        fmt_issues(&report.issues, SurfaceQualityCode::as_str),
        fmt_coverage(&report.coverage),
    )
    .into_bytes()
}

// ---- Core Dispatch Runners ----------------------------------------------------------------

fn run_surface_field(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let pos_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let norm_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let uv_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let idx_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let surface_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let tol_val = r.f64().ok_or_else(|| malformed("payload"))?;

    let positions = r.f32_vec(pos_len).ok_or_else(|| malformed("positions"))?;
    r.align8().ok_or_else(|| malformed("positions"))?;
    let normals = if (flags & FIELD_FLAG_HAS_NORMALS) != 0 {
        let v = r.f32_vec(norm_len).ok_or_else(|| malformed("normals"))?;
        r.align8().ok_or_else(|| malformed("normals"))?;
        Some(v)
    } else {
        None
    };
    let domain_uv = if (flags & FIELD_FLAG_HAS_DOMAIN_UV) != 0 {
        let v = r.f32_vec(uv_len).ok_or_else(|| malformed("domain_uv"))?;
        r.align8().ok_or_else(|| malformed("domain_uv"))?;
        Some(v)
    } else {
        None
    };
    let indices = r.u32_vec(idx_len).ok_or_else(|| malformed("indices"))?;
    r.align8().ok_or_else(|| malformed("indices"))?;
    let surfaces = decode_surfaces(&mut r, surface_count).ok_or_else(|| malformed("surfaces"))?;

    let mesh = AnalysisMeshInput {
        positions: &positions,
        normals: normals.as_deref(),
        domain_uv: domain_uv.as_deref(),
        indices: &indices,
    };
    let opts = SurfaceFieldOptions {
        tolerance: if (flags & FIELD_FLAG_HAS_TOLERANCE) != 0 {
            Some(tol_val)
        } else {
            None
        },
    };
    match surface_field(mesh, &surfaces, opts) {
        Ok(field) => Ok((0, encode_surface_field(&field))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_curvature_shading(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let kind_u32 = r.u32().ok_or_else(|| malformed("payload"))?;
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let range_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let kind = match kind_u32 {
        0 => CurvatureKind::Gaussian,
        1 => CurvatureKind::Mean,
        _ => {
            return Err(KernelError::invalid_value(
                "kind",
                "expected 0 (gaussian) or 1 (mean)",
            ));
        }
    };
    let field = decode_surface_field(&mut r)?;
    let opts = CurvatureShadingOptions {
        kind,
        range: if (flags & SHADING_FLAG_HAS_RANGE) != 0 {
            Some(range_val)
        } else {
            None
        },
    };
    match curvature_shading(&field, opts) {
        Ok(res) => Ok((0, encode_curvature_shading(&res))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_zebra_stripes(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let surface_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
    let options = decode_zebra_options(&mut r).ok_or_else(|| malformed("options"))?;
    let field = decode_surface_field(&mut r)?;
    let surfaces = decode_surfaces(&mut r, surface_count).ok_or_else(|| malformed("surfaces"))?;
    for s in &surfaces {
        surface_eval_safe(s)?;
    }
    match zebra_stripes(&field, &surfaces, &options) {
        Ok(tri) => Ok((0, encode_colored_triangles(&tri))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_curvature_comb(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let samples_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let scale_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let curve = decode_curve(&mut r).ok_or_else(|| malformed("curve"))?;
    let opts = CombOptions {
        samples: if (flags & COMB_FLAG_HAS_SAMPLES) != 0 {
            Some(samples_val)
        } else {
            None
        },
        scale: if (flags & COMB_FLAG_HAS_SCALE) != 0 {
            Some(scale_val)
        } else {
            None
        },
    };
    match curvature_comb(&curve, opts) {
        Ok(comb) => Ok((0, encode_curvature_comb(&comb))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_highlight_lines(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let mode = r.u32().ok_or_else(|| malformed("payload"))?;
    let surface_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let options = decode_highlight_options(&mut r)?;
    let surfaces = decode_surfaces(&mut r, surface_count).ok_or_else(|| malformed("surfaces"))?;
    match mode {
        HIGHLIGHT_MODE_LINES => match highlight_lines(&surfaces, &options) {
            Ok(lines) => Ok((0, encode_highlight_lines(&lines))),
            Err(be) => Ok((1, serialize_bevel_err(&be))),
        },
        HIGHLIGHT_MODE_TRACES => match trace_highlights(&surfaces, &options) {
            Ok(traced) => Ok((0, encode_traced_highlights(&traced))),
            Err(be) => Ok((1, serialize_bevel_err(&be))),
        },
        _ => Err(KernelError::invalid_value(
            "mode",
            "expected 0 (highlight_lines) or 1 (trace_highlights)",
        )),
    }
}

fn run_surface_deviation(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let target_kind = r.u32().ok_or_else(|| malformed("payload"))?;
    let surface_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let samples_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let band_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
    let tol_val = r.f64().ok_or_else(|| malformed("payload"))?;

    let bands = if (flags & DEVIATION_FLAG_HAS_BANDS) != 0 {
        Some(r.f64_vec(band_count).ok_or_else(|| malformed("bands"))?)
    } else {
        None
    };
    let surfaces = decode_surfaces(&mut r, surface_count).ok_or_else(|| malformed("surfaces"))?;
    let options = DeviationOptions {
        tolerance: if (flags & DEVIATION_FLAG_HAS_TOLERANCE) != 0 {
            Some(tol_val)
        } else {
            None
        },
        samples: if (flags & DEVIATION_FLAG_HAS_SAMPLES) != 0 {
            Some(samples_val)
        } else {
            None
        },
        bands,
    };

    let res = match target_kind {
        DEVIATION_TARGET_POINTS => {
            let count = r.u32().ok_or_else(|| malformed("target"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("target"))?;
            let pts = r.p3_vec(count).ok_or_else(|| malformed("points"))?;
            surface_deviation(&surfaces, DeviationTarget::Points(&pts), &options)
        }
        DEVIATION_TARGET_MESH => {
            let pos_len = r.u32().ok_or_else(|| malformed("target"))? as usize;
            let idx_len = r.u32().ok_or_else(|| malformed("target"))? as usize;
            let positions = r.f64_vec(pos_len).ok_or_else(|| malformed("positions"))?;
            let indices = r.u32_vec(idx_len).ok_or_else(|| malformed("indices"))?;
            r.align8().ok_or_else(|| malformed("indices"))?;
            surface_deviation(
                &surfaces,
                DeviationTarget::Mesh {
                    positions: &positions,
                    indices: &indices,
                },
                &options,
            )
        }
        DEVIATION_TARGET_SURFACES => {
            let count = r.u32().ok_or_else(|| malformed("target"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("target"))?;
            let targets = decode_surfaces(&mut r, count).ok_or_else(|| malformed("targets"))?;
            surface_deviation(&surfaces, DeviationTarget::Surfaces(&targets), &options)
        }
        _ => {
            return Err(KernelError::invalid_value(
                "target_kind",
                "expected 0 (points), 1 (mesh), or 2 (surfaces)",
            ));
        }
    };
    match res {
        Ok(report) => Ok((0, serialize_deviation_report(&report))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_measure_edge(op_id: u32, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    match op_id {
        EDGE_OP_MEASURE_EDGE => {
            let side_a = decode_side(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let side_b = decode_side(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let flags = r.u32().ok_or_else(|| malformed("payload"))?;
            let samples_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let a = decode_surface(&mut r).ok_or_else(|| malformed("a"))?;
            let b = decode_surface(&mut r).ok_or_else(|| malformed("b"))?;
            let samples = if (flags & EDGE_FLAG_HAS_SAMPLES) != 0 {
                Some(samples_val)
            } else {
                None
            };
            match measure_edge(&a, side_a, &b, side_b, samples) {
                Ok(res) => Ok((0, encode_edge_residual(&res))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        EDGE_OP_MEASURE_EDGE_TO => {
            let side_a = decode_side(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let target_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let flags = r.u32().ok_or_else(|| malformed("payload"))?;
            let samples_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let a = decode_surface(&mut r).ok_or_else(|| malformed("a"))?;
            let side_ids = r
                .u32_vec(target_count)
                .ok_or_else(|| malformed("target_sides"))?;
            r.align8().ok_or_else(|| malformed("target_sides"))?;
            let mut sides = Vec::with_capacity(target_count);
            for s_id in side_ids {
                sides.push(decode_side(s_id)?);
            }
            let target_surfaces =
                decode_surfaces(&mut r, target_count).ok_or_else(|| malformed("targets"))?;
            let targets: Vec<EdgeTarget<'_>> = target_surfaces
                .iter()
                .zip(sides.iter().copied())
                .map(|(surface, side)| EdgeTarget { surface, side })
                .collect();
            let samples = if (flags & EDGE_FLAG_HAS_SAMPLES) != 0 {
                Some(samples_val)
            } else {
                None
            };
            match measure_edge_to(&a, side_a, &targets, samples) {
                Ok(res) => Ok((0, encode_edge_residual(&res))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        EDGE_OP_ISOPARM => {
            let along = decode_dir(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let f = r.f64().ok_or_else(|| malformed("payload"))?;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            surface_eval_safe(&s)?;
            let curve = isoparm(&s, along, f);
            let mut w = BinWriter::with_capacity(curve_encoded_bytes(&curve));
            write_curve(&mut w, &curve);
            Ok((0, w.finish()))
        }
        EDGE_OP_CLOSEST_SIDE_POINT => {
            let side = decode_side(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let pt = r.p3().ok_or_else(|| malformed("point"))?;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            surface_eval_safe(&s)?;
            let hit = closest_side_point(&s, side, pt);
            let mut w = BinWriter::with_capacity(16);
            w.push_f64(hit.f);
            w.push_f64(hit.distance);
            Ok((0, w.finish()))
        }
        EDGE_OP_INFLECTION_RANGES => {
            let flags = r.u32().ok_or_else(|| malformed("payload"))?;
            let count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let name = r.utf8_str().ok_or_else(|| malformed("name"))?;
            let inflections = if (flags & FEATURE_FLAG_HAS_INFLECTIONS) != 0 {
                let mut ranges = Vec::with_capacity(count);
                for _ in 0..count {
                    let a = r.f64().ok_or_else(|| malformed("ranges"))?;
                    let b = r.f64().ok_or_else(|| malformed("ranges"))?;
                    ranges.push([a, b]);
                }
                Some(ranges)
            } else {
                None
            };
            let line = FeatureLine {
                name,
                curve: NurbsCurve {
                    degree: 1,
                    points: Vec::new(),
                    weights: None,
                    knots: Vec::new(),
                },
                continuity: None,
                inflections,
            };
            match inflection_ranges(&line) {
                Ok(ranges) => {
                    let mut w = BinWriter::with_capacity(8 + ranges.len() * 16);
                    w.push_u32(ranges.len() as u32);
                    w.push_u32(0);
                    for rng in ranges {
                        w.push_f64(rng[0]);
                        w.push_f64(rng[1]);
                    }
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        EDGE_OP_CURVE_FAIRNESS => {
            let options = decode_fairness_options(&mut r).ok_or_else(|| malformed("options"))?;
            let line = decode_feature_line(&mut r)?;
            match curve_fairness(&line, &options) {
                Ok(fair) => Ok((0, fmt_curve_fairness(&fair).into_bytes())),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        _ => Err(KernelError::invalid_value(
            "op_id",
            "unknown measure_edge op_id",
        )),
    }
}

fn run_check_surface_quality(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let surface_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let curve_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let cont_u32 = r.u32().ok_or_else(|| malformed("payload"))?;

    let samples_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let isoparms_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let max_net_0 = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let max_net_1 = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let pos_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let ang_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let curv_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let curv_floor_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let rate_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let adj_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let reach_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let fairness = decode_fairness_options(&mut r).ok_or_else(|| malformed("fairness"))?;

    let primary = if (flags & QUALITY_FLAG_HAS_CLASS_PRIMARY) != 0 {
        Some(decode_edge_limits(&mut r).ok_or_else(|| malformed("classes.primary"))?)
    } else {
        None
    };
    let blend = if (flags & QUALITY_FLAG_HAS_CLASS_BLEND) != 0 {
        Some(decode_edge_limits(&mut r).ok_or_else(|| malformed("classes.blend"))?)
    } else {
        None
    };
    let trim = if (flags & QUALITY_FLAG_HAS_CLASS_TRIM) != 0 {
        Some(decode_edge_limits(&mut r).ok_or_else(|| malformed("classes.trim"))?)
    } else {
        None
    };

    let highlights = if (flags & QUALITY_FLAG_HAS_HIGHLIGHTS) != 0 {
        Some(decode_highlight_options(&mut r)?)
    } else {
        None
    };

    let continuity = if (flags & QUALITY_FLAG_HAS_CONTINUITY) != 0 {
        Some(decode_continuity(cont_u32)?)
    } else {
        None
    };

    let mut surfaces = Vec::with_capacity(surface_count);
    for _ in 0..surface_count {
        surfaces.push(decode_named_surface(&mut r)?);
    }
    let mut curves = Vec::with_capacity(curve_count);
    for _ in 0..curve_count {
        curves.push(decode_feature_line(&mut r)?);
    }

    let options = SurfaceQualityOptions {
        position: if (flags & QUALITY_FLAG_HAS_POSITION) != 0 {
            Some(pos_val)
        } else {
            None
        },
        angle: if (flags & QUALITY_FLAG_HAS_ANGLE) != 0 {
            Some(ang_val)
        } else {
            None
        },
        curvature: if (flags & QUALITY_FLAG_HAS_CURVATURE) != 0 {
            Some(curv_val)
        } else {
            None
        },
        curvature_floor: if (flags & QUALITY_FLAG_HAS_CURVATURE_FLOOR) != 0 {
            Some(curv_floor_val)
        } else {
            None
        },
        rate: if (flags & QUALITY_FLAG_HAS_RATE) != 0 {
            Some(rate_val)
        } else {
            None
        },
        classes: EdgeClassLimitsMap {
            primary,
            blend,
            trim,
        },
        continuity,
        adjacency: if (flags & QUALITY_FLAG_HAS_ADJACENCY) != 0 {
            Some(adj_val)
        } else {
            None
        },
        reach: if (flags & QUALITY_FLAG_HAS_REACH) != 0 {
            Some(reach_val)
        } else {
            None
        },
        samples: if (flags & QUALITY_FLAG_HAS_SAMPLES) != 0 {
            Some(samples_val)
        } else {
            None
        },
        max_net: if (flags & QUALITY_FLAG_HAS_MAX_NET) != 0 {
            Some([max_net_0, max_net_1])
        } else {
            None
        },
        fairness,
        isoparms: if (flags & QUALITY_FLAG_HAS_ISOPARMS) != 0 {
            Some(isoparms_val)
        } else {
            None
        },
        highlights,
    };

    let input = SurfaceQualityInput {
        surfaces: &surfaces,
        curves: &curves,
    };
    match check_surface_quality(input, &options) {
        Ok(report) => Ok((0, serialize_quality_report(&report))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_fill(op_id: u32, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    if op_id != FILL_OP_FILL_N && op_id != FILL_OP_FILL_QUADS {
        return Err(KernelError::invalid_value("op_id", "unknown fill op_id"));
    }
    let mut r = BinReader::new(raw);
    let side_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let cont_u32 = r.u32().ok_or_else(|| malformed("payload"))?;
    let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
    let tol_val = r.f64().ok_or_else(|| malformed("payload"))?;

    let continuity = if (flags & FILL_FLAG_HAS_CONTINUITY) != 0 {
        Some(decode_continuity(cont_u32)?)
    } else {
        None
    };
    let tolerance = if (flags & FILL_FLAG_HAS_TOLERANCE) != 0 {
        Some(tol_val)
    } else {
        None
    };

    let mut boundaries = Vec::with_capacity(side_count);
    for _ in 0..side_count {
        let piece_count = r.u32().ok_or_else(|| malformed("boundaries"))? as usize;
        let _pad = r.u32().ok_or_else(|| malformed("boundaries"))?;
        let mut pieces = Vec::with_capacity(piece_count);
        for _ in 0..piece_count {
            let kind = r.u32().ok_or_else(|| malformed("boundary"))?;
            let side_u32 = r.u32().ok_or_else(|| malformed("boundary"))?;
            let b_flags = r.u32().ok_or_else(|| malformed("boundary"))?;
            let _pad = r.u32().ok_or_else(|| malformed("boundary"))?;
            match kind {
                FILL_BOUNDARY_SURFACE => {
                    let side = decode_side(side_u32)?;
                    let r0 = r.f64().ok_or_else(|| malformed("range"))?;
                    let r1 = r.f64().ok_or_else(|| malformed("range"))?;
                    let surface = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
                    let range = if (b_flags & FILL_BOUNDARY_FLAG_HAS_RANGE) != 0 {
                        Some([r0, r1])
                    } else {
                        None
                    };
                    pieces.push(FillBoundary::Surface {
                        surface,
                        side,
                        range,
                    });
                }
                FILL_BOUNDARY_CURVE => {
                    let curve = decode_curve(&mut r).ok_or_else(|| malformed("curve"))?;
                    pieces.push(FillBoundary::Curve { curve });
                }
                _ => {
                    return Err(KernelError::invalid_value(
                        "boundary.kind",
                        "expected 0 (surface) or 1 (curve)",
                    ));
                }
            }
        }
        boundaries.push(pieces);
    }

    let options = FillOptions {
        boundaries,
        continuity,
        tolerance,
    };
    let res = match op_id {
        FILL_OP_FILL_N => fill_n(&options),
        FILL_OP_FILL_QUADS => fill_quads(&options, (flags & FILL_FLAG_SPOKES) != 0),
        _ => unreachable!(),
    };
    match res {
        Ok(fill_res) => Ok((0, encode_fill_result(&fill_res))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

// ---- Scalar C-ABI Exports (`mk_ff_*`) -----------------------------------------------------

/// Compute per-vertex normals, Gaussian/mean curvatures, and exact patch parameters for a render mesh.
#[no_mangle]
pub extern "C" fn mk_ff_surface_field(payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_surface_field(raw))
}

/// Map a `SurfaceField`'s Gaussian or mean curvature to diverging blue-white-red vertex-colored triangles.
#[no_mangle]
pub extern "C" fn mk_ff_curvature_shading(payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_curvature_shading(raw))
}

/// Generate adaptively subdivided zebra-stripe reflection triangles from a `SurfaceField`.
#[no_mangle]
pub extern "C" fn mk_ff_zebra_stripes(payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_zebra_stripes(raw))
}

/// Generate a line-list curvature comb (teeth + tip envelope) for a NURBS curve.
#[no_mangle]
pub extern "C" fn mk_ff_curvature_comb(payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_curvature_comb(raw))
}

/// Extract reflection, isophote, or section highlight lines (`mode=0`) or raw traces (`mode=1`).
#[no_mangle]
pub extern "C" fn mk_ff_highlight_lines(payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_highlight_lines(raw))
}

/// Compute bidirectional sampled deviation between NURBS surfaces and points, meshes, or target surfaces.
#[no_mangle]
pub extern "C" fn mk_ff_surface_deviation(payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_surface_deviation(raw))
}

/// Measure edge continuity, extract isoparms, invert side points, validate inflection ranges, or judge curve fairness.
/// `op_id`: 0=measure_edge, 1=measure_edge_to, 2=isoparm, 3=closest_side_point, 4=inflection_ranges, 5=curve_fairness.
#[no_mangle]
pub extern "C" fn mk_ff_measure_edge(op_id: u32, payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_measure_edge(op_id, raw))
}

/// Run the full NURBS surface-quality gate (density, edge continuity, fairness, highlights, coverage).
#[no_mangle]
pub extern "C" fn mk_ff_check_surface_quality(payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_check_surface_quality(raw))
}

/// Fill an N-sided hole (`op_id`: 0=fill_n, 1=fill_quads) with coupled faired NURBS quads.
#[no_mangle]
pub extern "C" fn mk_ff_fill(op_id: u32, payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_fill(op_id, raw))
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_modeling_kernel::nurbs::basis::surface_domain;
    use forgeax_modeling_kernel::nurbs::construct::interpolate_grid;
    use forgeax_modeling_kernel::nurbs::eval::surface_curvature;
    use forgeax_modeling_kernel::nurbs::types::{InterpolateGridOptions, Parametrization};
    use std::f64::consts::FRAC_1_SQRT_2;

    fn height_patch(
        x0: f64,
        x1: f64,
        y0: f64,
        y1: f64,
        f: impl Fn(f64, f64) -> f64,
    ) -> NurbsSurface {
        let mut grid = Vec::with_capacity(4);
        for i in 0..4 {
            let x = x0 + (x1 - x0) * (i as f64) / 3.0;
            let mut row = Vec::with_capacity(4);
            for j in 0..4 {
                let y = y0 + (y1 - y0) * (j as f64) / 3.0;
                row.push([x, y, f(x, y)]);
            }
            grid.push(row);
        }
        interpolate_grid(
            &grid,
            &InterpolateGridOptions {
                parametrization: Some(Parametrization::Uniform),
                ..Default::default()
            },
        )
        .unwrap()
    }

    fn quarter_arc() -> NurbsCurve {
        NurbsCurve {
            degree: 2,
            points: vec![[1.0, 0.0, 0.0], [1.0, 1.0, 0.0], [0.0, 1.0, 0.0]],
            weights: Some(vec![1.0, FRAC_1_SQRT_2, 1.0]),
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        }
    }

    fn sample_patch_mesh(
        s: &NurbsSurface,
        nu: usize,
        nv: usize,
    ) -> (Vec<f32>, Vec<f32>, Vec<f32>, Vec<u32>) {
        let ((u0, u1), (v0, v1)) = surface_domain(s);
        let mut pos = Vec::with_capacity((nu + 1) * (nv + 1) * 3);
        let mut nrm = Vec::with_capacity((nu + 1) * (nv + 1) * 3);
        let mut uv1 = Vec::with_capacity((nu + 1) * (nv + 1) * 2);
        for i in 0..=nu {
            let su = (i as f64) / (nu as f64);
            let u = u0 + (u1 - u0) * su;
            for j in 0..=nv {
                let sv = (j as f64) / (nv as f64);
                let v = v0 + (v1 - v0) * sv;
                let c = surface_curvature(s, u, v).unwrap();
                pos.extend_from_slice(&[c.point[0] as f32, c.point[1] as f32, c.point[2] as f32]);
                nrm.extend_from_slice(&[c.normal[0] as f32, c.normal[1] as f32, c.normal[2] as f32]);
                uv1.extend_from_slice(&[su as f32, sv as f32]);
            }
        }
        let stride = (nv + 1) as u32;
        let mut idx = Vec::with_capacity(nu * nv * 6);
        for i in 0..(nu as u32) {
            for j in 0..(nv as u32) {
                let a = i * stride + j;
                let b = (i + 1) * stride + j;
                let c = (i + 1) * stride + (j + 1);
                let d = i * stride + (j + 1);
                idx.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        (pos, nrm, uv1, idx)
    }

    fn push_str(w: &mut BinWriter, s: &str) {
        w.push_u32(s.len() as u32);
        w.buf.extend_from_slice(s.as_bytes());
        w.align8();
    }

    fn write_zebra_opts(w: &mut BinWriter, z: &ZebraOptions) {
        let mut flags = 0u32;
        if z.eye.is_some() {
            flags |= ZEBRA_FLAG_HAS_EYE;
        }
        if z.direction.is_some() {
            flags |= ZEBRA_FLAG_HAS_DIRECTION;
        }
        if z.width.is_some() {
            flags |= ZEBRA_FLAG_HAS_WIDTH;
        }
        if z.orientation.is_some() {
            flags |= ZEBRA_FLAG_HAS_ORIENTATION;
        }
        if z.refine.is_some() {
            flags |= ZEBRA_FLAG_HAS_REFINE;
        }
        w.push_u32(flags);
        w.push_u32(z.refine.unwrap_or(0) as u32);
        w.push_p3(z.eye.unwrap_or([0.0; 3]));
        w.push_p3(z.direction.unwrap_or([0.0; 3]));
        w.push_p3(z.right);
        w.push_p3(z.up);
        w.push_f64(z.width.unwrap_or(0.0));
        w.push_f64(z.orientation.unwrap_or(0.0));
    }

    #[test]
    fn roundtrip_surface_field_shading_and_zebra() {
        let surf = height_patch(-1.0, 1.0, -1.0, 1.0, |x, y| 0.2 * (x * x + y * y));
        let (pos, nrm, uv1, idx) = sample_patch_mesh(&surf, 6, 6);

        // 1. surface_field
        let mut w = BinWriter::with_capacity(4096);
        w.push_u32(pos.len() as u32);
        w.push_u32(nrm.len() as u32);
        w.push_u32(uv1.len() as u32);
        w.push_u32(idx.len() as u32);
        w.push_u32(1);
        w.push_u32(FIELD_FLAG_HAS_NORMALS | FIELD_FLAG_HAS_DOMAIN_UV);
        w.push_f64(0.0);
        w.push_f32_slice(&pos);
        w.align8();
        w.push_f32_slice(&nrm);
        w.align8();
        w.push_f32_slice(&uv1);
        w.align8();
        w.push_u32_slice(&idx);
        w.align8();
        write_surface(&mut w, &surf);
        let payload = w.finish();

        let (status, field_blob) = run_surface_field(&payload).unwrap();
        assert_eq!(status, 0);
        let mut fr = BinReader::new(&field_blob);
        let field = decode_surface_field(&mut fr).unwrap();
        assert_eq!(field.exact_vertices, pos.len() / 3);
        assert_eq!(field.indices.len(), idx.len());

        // 2. curvature_shading
        let mut sw = BinWriter::with_capacity(16 + field_blob.len());
        sw.push_u32(0); // gaussian
        sw.push_u32(0); // auto range
        sw.push_f64(0.0);
        sw.buf.extend_from_slice(&field_blob);
        let (status, shade_blob) = run_curvature_shading(&sw.finish()).unwrap();
        assert_eq!(status, 0);
        let mut sr = BinReader::new(&shade_blob);
        let triangles = sr.u32().unwrap();
        let kind = sr.u32().unwrap();
        let range = sr.f64().unwrap();
        assert_eq!(triangles as usize, idx.len() / 3);
        assert_eq!(kind, 0);
        assert!(range > 0.0);

        // 3. zebra_stripes
        let zebra = ZebraOptions {
            eye: None,
            direction: Some([0.0, 0.0, 1.0]),
            right: [1.0, 0.0, 0.0],
            up: [0.0, 1.0, 0.0],
            width: Some(5.0),
            orientation: None,
            refine: Some(2),
        };
        let mut zw = BinWriter::with_capacity(256 + field_blob.len() + surface_encoded_bytes(&surf));
        zw.push_u32(1);
        zw.push_u32(0);
        write_zebra_opts(&mut zw, &zebra);
        zw.buf.extend_from_slice(&field_blob);
        write_surface(&mut zw, &surf);
        let (status, zebra_blob) = run_zebra_stripes(&zw.finish()).unwrap();
        assert_eq!(status, 0);
        let mut zr = BinReader::new(&zebra_blob);
        let z_tris = zr.u32().unwrap() as usize;
        assert!(z_tris > idx.len() / 3);
    }

    #[test]
    fn roundtrip_curvature_comb_and_domain_error() {
        let arc = quarter_arc();
        let mut w = BinWriter::with_capacity(16 + curve_encoded_bytes(&arc));
        w.push_u32(COMB_FLAG_HAS_SAMPLES | COMB_FLAG_HAS_SCALE);
        w.push_u32(9);
        w.push_f64(0.1);
        write_curve(&mut w, &arc);
        let (status, blob) = run_curvature_comb(&w.finish()).unwrap();
        assert_eq!(status, 0);
        let mut r = BinReader::new(&blob);
        let pos_len = r.u32().unwrap();
        let col_len = r.u32().unwrap();
        let scale = r.f64().unwrap();
        let max_k = r.f64().unwrap();
        assert_eq!(pos_len, (9 + 8) * 6);
        assert_eq!(col_len, (9 + 8) * 8);
        assert!((scale - 0.1).abs() < 1e-12);
        assert!((max_k - 1.0).abs() < 1e-9);

        // Domain error: samples = 1
        let mut bad = BinWriter::with_capacity(16 + curve_encoded_bytes(&arc));
        bad.push_u32(COMB_FLAG_HAS_SAMPLES);
        bad.push_u32(1);
        bad.push_f64(0.0);
        write_curve(&mut bad, &arc);
        let (status, err_blob) = run_curvature_comb(&bad.finish()).unwrap();
        assert_eq!(status, 1);
        let err_str = std::str::from_utf8(&err_blob).unwrap();
        assert!(err_str.contains("model-invalid-argument"));
    }

    #[test]
    fn roundtrip_highlight_lines_and_traces() {
        let h = FRAC_1_SQRT_2;
        let radius = 0.2;
        let cyl = NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points: vec![
                [0.0, radius, 0.0],
                [0.5, radius, 0.0],
                [0.0, radius, radius],
                [0.5, radius, radius],
                [0.0, 0.0, radius],
                [0.5, 0.0, radius],
            ],
            weights: Some(vec![1.0, 1.0, h, h, 1.0, 1.0]),
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };

        for mode in [HIGHLIGHT_MODE_LINES, HIGHLIGHT_MODE_TRACES] {
            let mut w = BinWriter::with_capacity(128 + surface_encoded_bytes(&cyl));
            w.push_u32(mode);
            w.push_u32(1);
            w.push_u32(HIGHLIGHT_FIELD_SECTION);
            w.push_u32(0);
            w.push_f64(0.0);
            w.push_p3([1.0, 0.0, 0.0]);
            w.push_f64(0.1);
            w.push_f64(0.0);
            write_surface(&mut w, &cyl);
            let (status, blob) = run_highlight_lines(&w.finish()).unwrap();
            assert_eq!(status, 0);
            let mut r = BinReader::new(&blob);
            let count = r.u32().unwrap();
            assert_eq!(count, 5);
        }
    }

    #[test]
    fn roundtrip_surface_deviation_all_targets() {
        let plane = height_patch(0.0, 1.0, 0.0, 1.0, |_, _| 0.0);

        // Points target
        let mut wp = BinWriter::with_capacity(512);
        wp.push_u32(DEVIATION_TARGET_POINTS);
        wp.push_u32(1);
        wp.push_u32(DEVIATION_FLAG_HAS_TOLERANCE);
        wp.push_u32(0);
        wp.push_u32(0);
        wp.push_u32(0);
        wp.push_f64(1e-3);
        write_surface(&mut wp, &plane);
        wp.push_u32(2);
        wp.push_u32(0);
        wp.push_p3([0.25, 0.25, 0.0]);
        wp.push_p3([0.75, 0.75, 0.0]);
        let (st, blob) = run_surface_deviation(&wp.finish()).unwrap();
        assert_eq!(st, 0);
        let json = std::str::from_utf8(&blob).unwrap();
        assert!(json.contains("\"pass\":true"));
        assert!(!json.contains("\"toTarget\""));

        // Mesh target
        let mut wm = BinWriter::with_capacity(512);
        wm.push_u32(DEVIATION_TARGET_MESH);
        wm.push_u32(1);
        wm.push_u32(DEVIATION_FLAG_HAS_SAMPLES);
        wm.push_u32(4);
        wm.push_u32(0);
        wm.push_u32(0);
        wm.push_f64(0.0);
        write_surface(&mut wm, &plane);
        let mpos = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0];
        let midx = [0u32, 1, 2, 0, 2, 3];
        wm.push_u32(mpos.len() as u32);
        wm.push_u32(midx.len() as u32);
        wm.push_f64_slice(&mpos);
        wm.push_u32_slice(&midx);
        wm.align8();
        let (st, blob) = run_surface_deviation(&wm.finish()).unwrap();
        assert_eq!(st, 0);
        let json = std::str::from_utf8(&blob).unwrap();
        assert!(json.contains("\"pass\":true"));
        assert!(json.contains("\"toTarget\""));

        // Surfaces target
        let mut ws = BinWriter::with_capacity(512);
        ws.push_u32(DEVIATION_TARGET_SURFACES);
        ws.push_u32(1);
        ws.push_u32(DEVIATION_FLAG_HAS_SAMPLES);
        ws.push_u32(4);
        ws.push_u32(0);
        ws.push_u32(0);
        ws.push_f64(0.0);
        write_surface(&mut ws, &plane);
        ws.push_u32(1);
        ws.push_u32(0);
        write_surface(&mut ws, &plane);
        let (st, blob) = run_surface_deviation(&ws.finish()).unwrap();
        assert_eq!(st, 0);
        let json = std::str::from_utf8(&blob).unwrap();
        assert!(json.contains("\"pass\":true"));
    }

    #[test]
    fn roundtrip_measure_edge_all_six_ops() {
        let a = height_patch(0.0, 1.0, 0.0, 1.0, |_, _| 0.0);
        let b = height_patch(1.0, 2.0, 0.0, 1.0, |_, _| 0.0);

        // op 0: measure_edge
        let mut w0 = BinWriter::with_capacity(512);
        w0.push_u32(1); // U1
        w0.push_u32(0); // U0
        w0.push_u32(EDGE_FLAG_HAS_SAMPLES);
        w0.push_u32(8);
        write_surface(&mut w0, &a);
        write_surface(&mut w0, &b);
        let (st, blob) = run_measure_edge(EDGE_OP_MEASURE_EDGE, &w0.finish()).unwrap();
        assert_eq!(st, 0);
        let mut r0 = BinReader::new(&blob);
        assert!(r0.f64().unwrap() < 1e-12); // gap
        assert!(r0.f64().unwrap() < 1e-9); // angle

        // op 1: measure_edge_to
        let mut w1 = BinWriter::with_capacity(512);
        w1.push_u32(1); // U1
        w1.push_u32(1); // target_count
        w1.push_u32(EDGE_FLAG_HAS_SAMPLES);
        w1.push_u32(8);
        write_surface(&mut w1, &a);
        w1.push_u32(0); // U0
        w1.align8();
        write_surface(&mut w1, &b);
        let (st, blob) = run_measure_edge(EDGE_OP_MEASURE_EDGE_TO, &w1.finish()).unwrap();
        assert_eq!(st, 0);
        assert_eq!(blob.len(), 56);

        // op 2: isoparm
        let mut w2 = BinWriter::with_capacity(512);
        w2.push_u32(0); // U
        w2.push_u32(0);
        w2.push_f64(0.5);
        write_surface(&mut w2, &a);
        let (st, blob) = run_measure_edge(EDGE_OP_ISOPARM, &w2.finish()).unwrap();
        assert_eq!(st, 0);
        let mut r2 = BinReader::new(&blob);
        let iso = decode_curve(&mut r2).unwrap();
        assert_eq!(iso.degree, a.degree_u);

        // op 3: closest_side_point
        let mut w3 = BinWriter::with_capacity(512);
        w3.push_u32(1); // U1 (x=1, y in [0, 1])
        w3.push_u32(0);
        w3.push_p3([1.0, 0.25, 0.0]);
        write_surface(&mut w3, &a);
        let (st, blob) = run_measure_edge(EDGE_OP_CLOSEST_SIDE_POINT, &w3.finish()).unwrap();
        assert_eq!(st, 0);
        let mut r3 = BinReader::new(&blob);
        assert!((r3.f64().unwrap() - 0.25).abs() < 1e-9);
        assert!(r3.f64().unwrap() < 1e-9);

        // op 4: inflection_ranges
        let mut w4 = BinWriter::with_capacity(128);
        w4.push_u32(FEATURE_FLAG_HAS_INFLECTIONS);
        w4.push_u32(1);
        push_str(&mut w4, "crest");
        w4.push_f64(0.2);
        w4.push_f64(0.8);
        let (st, blob) = run_measure_edge(EDGE_OP_INFLECTION_RANGES, &w4.finish()).unwrap();
        assert_eq!(st, 0);
        let mut r4 = BinReader::new(&blob);
        assert_eq!(r4.u32().unwrap(), 1);
        let _ = r4.u32().unwrap();
        assert!((r4.f64().unwrap() - 0.2).abs() < 1e-12);
        assert!((r4.f64().unwrap() - 0.8).abs() < 1e-12);

        // op 5: curve_fairness
        let arc = quarter_arc();
        let mut w5 = BinWriter::with_capacity(256 + curve_encoded_bytes(&arc));
        w5.push_u32(FAIRNESS_FLAG_HAS_SAMPLES);
        w5.push_u32(64);
        w5.push_u32(0);
        w5.push_u32(0);
        w5.push_f64(0.0);
        w5.push_f64(0.0);
        w5.push_f64(0.0);
        w5.push_u32(0); // feature flags
        w5.push_u32(0); // cont
        w5.push_u32(0); // range_count
        w5.push_u32(0);
        push_str(&mut w5, "arc");
        write_curve(&mut w5, &arc);
        let (st, blob) = run_measure_edge(EDGE_OP_CURVE_FAIRNESS, &w5.finish()).unwrap();
        assert_eq!(st, 0);
        let json = std::str::from_utf8(&blob).unwrap();
        assert!(json.contains("\"name\":\"arc\""));
        assert!(json.contains("\"pass\":true"));
    }

    #[test]
    fn roundtrip_check_surface_quality() {
        let a = height_patch(0.0, 1.0, 0.0, 1.0, |_, _| 0.0);
        let b = height_patch(1.0, 2.0, 0.0, 1.0, |_, _| 0.0);
        let mut w = BinWriter::with_capacity(2048);
        w.push_u32(2); // surface_count
        w.push_u32(0); // curve_count
        w.push_u32(QUALITY_FLAG_HAS_CONTINUITY | QUALITY_FLAG_HAS_CLASS_BLEND);
        w.push_u32(2); // G2
        w.push_u32(0); // samples
        w.push_u32(0); // isoparms
        w.push_u32(0); // max_net_0
        w.push_u32(0); // max_net_1
        for _ in 0..7 {
            w.push_f64(0.0);
        }
        // FairnessOptions (40 bytes)
        for _ in 0..4 {
            w.push_u32(0);
        }
        for _ in 0..3 {
            w.push_f64(0.0);
        }
        // classes.blend (rateRatio = Infinity)
        w.push_u32(EDGE_LIMITS_FLAG_RATE_RATIO);
        w.push_u32(0);
        w.push_f64(0.0);
        w.push_f64(0.0);
        w.push_f64(0.0);
        w.push_f64(f64::INFINITY);

        for (name, surf) in [("left", &a), ("right", &b)] {
            w.push_u32(0); // flags
            w.push_u32(0); // inf_u
            w.push_u32(0); // inf_v
            w.push_u32(0); // tr_packed
            w.push_u32(0); // trim_count
            w.push_u32(0); // seam_count
            w.push_f64(0.0);
            w.push_f64(0.0);
            w.push_f64(0.0);
            push_str(&mut w, name);
            write_surface(&mut w, surf);
        }

        let (st, blob) = run_check_surface_quality(&w.finish()).unwrap();
        assert_eq!(st, 0);
        let json = std::str::from_utf8(&blob).unwrap();
        assert!(json.contains("\"pass\":true"));
        assert!(json.contains("\"rateRatio\":\"Infinity\""));
        assert!(json.contains("\"achieved\":\"G3\""));
    }

    #[test]
    fn roundtrip_fill_n_and_fill_quads() {
        // 4 planar border strips surrounding [0, 1] x [0, 1] on z = 0
        let left = height_patch(-1.0, 0.0, 0.0, 1.0, |_, _| 0.0); // U1
        let top = height_patch(0.0, 1.0, 1.0, 2.0, |_, _| 0.0); // V0
        let right = height_patch(1.0, 2.0, 0.0, 1.0, |_, _| 0.0); // U0
        let bottom = height_patch(0.0, 1.0, -1.0, 0.0, |_, _| 0.0); // V1

        let sides = [(&left, 1u32), (&top, 2u32), (&right, 0u32), (&bottom, 3u32)];

        for (op_id, flags) in [
            (FILL_OP_FILL_N, FILL_FLAG_HAS_CONTINUITY),
            (FILL_OP_FILL_QUADS, FILL_FLAG_HAS_CONTINUITY | FILL_FLAG_SPOKES),
        ] {
            let mut w = BinWriter::with_capacity(4096);
            w.push_u32(4); // side_count
            w.push_u32(flags);
            w.push_u32(1); // G1
            w.push_u32(0);
            w.push_f64(0.0);
            for (surf, side_id) in sides {
                w.push_u32(1); // piece_count
                w.push_u32(0);
                w.push_u32(FILL_BOUNDARY_SURFACE);
                w.push_u32(side_id);
                w.push_u32(0); // no range
                w.push_u32(0);
                w.push_f64(0.0);
                w.push_f64(0.0);
                write_surface(&mut w, surf);
            }
            let (st, blob) = run_fill(op_id, &w.finish()).unwrap();
            assert_eq!(st, 0);
            let mut r = BinReader::new(&blob);
            let patch_count = r.u32().unwrap();
            let res_count = r.u32().unwrap();
            let spread = r.f64().unwrap();
            assert_eq!(patch_count, 4);
            assert_eq!(res_count, 8);
            assert!(spread < 1.0);
        }

        // Domain error: 2 sides
        let mut bad = BinWriter::with_capacity(24);
        bad.push_u32(2);
        bad.push_u32(0);
        bad.push_u32(0);
        bad.push_u32(0);
        bad.push_f64(0.0);
        bad.push_u32(0);
        bad.push_u32(0);
        bad.push_u32(0);
        bad.push_u32(0);
        let (st, err_blob) = run_fill(FILL_OP_FILL_N, &bad.finish()).unwrap();
        assert_eq!(st, 1);
        assert!(std::str::from_utf8(&err_blob)
            .unwrap()
            .contains("model-invalid-argument"));
    }

    #[test]
    fn rejects_malformed_and_unknown_ops_cleanly() {
        assert!(run_surface_field(&[]).is_err());
        assert!(run_curvature_shading(&[]).is_err());
        assert!(run_zebra_stripes(&[]).is_err());
        assert!(run_curvature_comb(&[]).is_err());
        assert!(run_highlight_lines(&[]).is_err());
        assert!(run_surface_deviation(&[]).is_err());
        assert!(run_measure_edge(99, &[]).is_err());
        assert!(run_check_surface_quality(&[]).is_err());
        assert!(run_fill(99, &[]).is_err());
    }
}
