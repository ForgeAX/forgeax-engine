//! Scalar C-ABI WASM exports for B-Rep quadrangulation, Blossom minimum-cost perfect matching,
//! feature-constrained 4-RoSy cross fields, field-aligned trimmed face quads, and fail-closed
//! owned-vertex Laplacian relaxation.
//!
//! Status convention for `-> i32` exports (matching `brep.rs` and `brep_ops.rs`):
//! - `0`: succeeded (`rt.last_blob` holds the output payload)
//! - `1`: domain/validation error (`rt.last_blob` holds structured `BevelError` JSON)
//! - `< 0`: kernel/FFI error (`rt.last_error_*` holds `KernelError`)

use std::collections::BTreeMap;
use std::fmt::Write as _;

use forgeax_modeling_kernel::brep::matching::{min_cost_perfect_matching, MatchEdge};
use forgeax_modeling_kernel::brep::quad::{
    quadrangulate, relax_owned, scaled_jacobian, FaceQuality, QuadOptions, QuadReport, QuadResult,
    QuadSource, TrimmedMode,
};
use forgeax_modeling_kernel::brep::quad_trimmed::TrimmedQuadFallback;
use forgeax_modeling_kernel::brep::tessellate::{TessellateOptions, UvOptions};
use forgeax_modeling_kernel::brep::vec::P3;
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::ops::bevel_full::BevelError;
use forgeax_modeling_kernel::quad::constrained_field::{
    constrained_face_field, ConstrainedField, ConstrainedFieldOptions, ConstrainedFieldReport,
};
use forgeax_modeling_kernel::quad::cross_field::{CrossFieldReport, SolveKind};
use forgeax_modeling_kernel::quad::field::FieldSite;
use forgeax_modeling_kernel::quad::field_quads::{
    field_quads, AlignmentStats, FieldQuadsFallback, FieldQuadsOptions, FieldQuadsReport,
    FieldQuadsResult,
};
use forgeax_modeling_kernel::uv::fxem::{encode_fxem_dense, FxemNames};

use crate::brep::{run_counted, with_brep_shape};
use crate::kernel_status;

// ---- Wire Constants -----------------------------------------------------------------------

const QUAD_FLAG_CREASE: u32 = 1 << 0;
const QUAD_FLAG_ISO_QUADRIC: u32 = 1 << 1;
const QUAD_FLAG_FALLBACK_SPLIT3: u32 = 1 << 2;
const QUAD_FLAG_DOMINANT_SJ_FLOOR: u32 = 1 << 3;

const QUAD_SOURCE_ANALYTIC: u8 = 0;
const QUAD_SOURCE_BOOLEAN: u8 = 1;
const QUAD_SOURCE_CUT: u8 = 2;
const QUAD_SOURCE_TRIM: u8 = 3;
const QUAD_SOURCE_MERGE: u8 = 4;

const TRIMMED_MODE_BLOSSOM: u8 = 0;
const TRIMMED_MODE_BLOSSOM_PENALTY: u8 = 1;
const TRIMMED_MODE_QUAD_DOMINANT: u8 = 2;
const TRIMMED_MODE_BLOSSOM_ROW: u8 = 3;
const TRIMMED_MODE_REJECT: u8 = 4;

const CF_OPT_ANGLE: u32 = 1 << 0;
const CF_OPT_CHORD: u32 = 1 << 1;
const CF_OPT_CREASE: u32 = 1 << 2;
const CF_OPT_UV: u32 = 1 << 3;
const CF_OPT_UV_GUTTER: u32 = 1 << 4;
const CF_OPT_FACES: u32 = 1 << 5;
const CF_OPT_ZONE_WIDTH: u32 = 1 << 6;
const CF_OPT_MAX_PIN_JUMP: u32 = 1 << 7;

const FQ_OPT_SPACING: u32 = 1 << 0;
const FQ_OPT_INTERIOR_SPACING: u32 = 1 << 1;
const FQ_OPT_ROWS: u32 = 1 << 2;
const FQ_OPT_ALIGNMENT_WEIGHT: u32 = 1 << 3;
const FQ_OPT_SJ_FLOOR: u32 = 1 << 4;
const FQ_OPT_MAX_TRIANGLES: u32 = 1 << 5;
const FQ_OPT_HAS_FIELD: u32 = 1 << 6;

const FQ_FALLBACK_NONE: u32 = 0;
const FQ_FALLBACK_TRIANGLES: u32 = 1;
const FQ_FALLBACK_SPLIT3: u32 = 2;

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

    fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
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

    fn u8(&mut self) -> Option<u8> {
        Some(self.take(1)?[0])
    }

    fn u16(&mut self) -> Option<u16> {
        let b = self.take(2)?;
        Some(u16::from_le_bytes([b[0], b[1]]))
    }

    fn u32(&mut self) -> Option<u32> {
        let b = self.take(4)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn i32(&mut self) -> Option<i32> {
        let b = self.take(4)?;
        Some(i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    #[cfg(test)]
    fn u64(&mut self) -> Option<u64> {
        let b = self.take(8)?;
        Some(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn f64(&mut self) -> Option<f64> {
        let b = self.take(8)?;
        Some(f64::from_bits(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ])))
    }

    fn p3(&mut self) -> Option<P3> {
        Some([self.f64()?, self.f64()?, self.f64()?])
    }

    fn utf8(&mut self, len: usize) -> Option<String> {
        let raw = self.take(len)?;
        std::str::from_utf8(raw).ok().map(str::to_string)
    }

    fn u32_vec(&mut self, count: usize) -> Option<Vec<u32>> {
        let byte_len = count.checked_mul(4)?;
        if self.remaining() < byte_len {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push(self.u32()?);
        }
        Some(out)
    }

    fn i32_vec(&mut self, count: usize) -> Option<Vec<i32>> {
        let byte_len = count.checked_mul(4)?;
        if self.remaining() < byte_len {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push(self.i32()?);
        }
        Some(out)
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

    fn push_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_i32(&mut self, v: i32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_bits().to_le_bytes());
    }

    fn push_p3(&mut self, p: P3) {
        self.push_f64(p[0]);
        self.push_f64(p[1]);
        self.push_f64(p[2]);
    }

    fn push_bytes(&mut self, s: &[u8]) {
        self.buf.extend_from_slice(s);
    }

    fn push_u32_slice(&mut self, s: &[u32]) {
        for &v in s {
            self.push_u32(v);
        }
    }

    fn push_f64_slice(&mut self, s: &[f64]) {
        for &v in s {
            self.push_f64(v);
        }
    }

    fn pad8(&mut self) {
        let rem = self.buf.len() & 7;
        if rem != 0 {
            self.buf.resize(self.buf.len() + (8 - rem), 0);
        }
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

// ---- 1. B-Rep Quadrangulation -------------------------------------------------------------

fn decode_quad_source(tag: u8) -> Result<QuadSource, KernelError> {
    match tag {
        QUAD_SOURCE_ANALYTIC => Ok(QuadSource::Analytic),
        QUAD_SOURCE_BOOLEAN => Ok(QuadSource::Boolean),
        QUAD_SOURCE_CUT => Ok(QuadSource::Cut),
        QUAD_SOURCE_TRIM => Ok(QuadSource::Trim),
        QUAD_SOURCE_MERGE => Ok(QuadSource::Merge),
        _ => Err(malformed("quadrangulate")),
    }
}

fn decode_trimmed_mode(tag: u8) -> Result<TrimmedMode, KernelError> {
    match tag {
        TRIMMED_MODE_BLOSSOM => Ok(TrimmedMode::Blossom),
        TRIMMED_MODE_BLOSSOM_PENALTY => Ok(TrimmedMode::BlossomPenalty),
        TRIMMED_MODE_QUAD_DOMINANT => Ok(TrimmedMode::QuadDominant),
        TRIMMED_MODE_BLOSSOM_ROW => Ok(TrimmedMode::BlossomRow),
        TRIMMED_MODE_REJECT => Ok(TrimmedMode::Reject),
        _ => Err(malformed("quadrangulate")),
    }
}

fn decode_quad_options(bytes: &[u8]) -> Result<QuadOptions, KernelError> {
    let mut r = BinReader::new(bytes);
    let flags = r.u32().ok_or_else(|| malformed("quadrangulate"))?;
    let source = decode_quad_source(r.u8().ok_or_else(|| malformed("quadrangulate"))?)?;
    let trimmed = decode_trimmed_mode(r.u8().ok_or_else(|| malformed("quadrangulate"))?)?;
    let reserved = r.u16().ok_or_else(|| malformed("quadrangulate"))?;
    if reserved != 0 {
        return Err(malformed("quadrangulate"));
    }
    let size = r.f64().ok_or_else(|| malformed("quadrangulate"))?;
    let crease_val = r.f64().ok_or_else(|| malformed("quadrangulate"))?;
    Ok(QuadOptions {
        size,
        crease: ((flags & QUAD_FLAG_CREASE) != 0).then_some(crease_val),
        source,
        trimmed,
        iso_quadric: (flags & QUAD_FLAG_ISO_QUADRIC) != 0,
        fallback: ((flags & QUAD_FLAG_FALLBACK_SPLIT3) != 0)
            .then_some(TrimmedQuadFallback::Split3),
        dominant_sj_floor: (flags & QUAD_FLAG_DOMINANT_SJ_FLOOR) != 0,
    })
}

fn format_quad_report_json(report: &QuadReport) -> String {
    format!(
        "{{\"faces\":{},\"quads\":{},\"triangles\":{},\"degenerate\":{},\"scaledJacobian\":{{\"min\":{},\"mean\":{}}},\"openEdges\":{},\"nonManifoldEdges\":{},\"singularities\":{}}}",
        report.faces,
        report.quads,
        report.triangles,
        report.degenerate,
        json_f64(report.scaled_jacobian.min),
        json_f64(report.scaled_jacobian.mean),
        report.open_edges,
        report.non_manifold_edges,
        report.singularities,
    )
}

fn format_face_quality_json(rows: &[FaceQuality]) -> String {
    let mut out = String::from("[");
    for (i, q) in rows.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(
            out,
            "{{\"face\":{},\"minSj\":{},\"foldedPairs\":{},\"unresolved\":{},\"quads\":{},\"triangles\":{},\"rowSkipped\":{},\"fallback\":{},\"rowQuads\":{},\"split3\":{}}}",
            q.face,
            json_f64(q.min_sj),
            q.folded_pairs,
            q.unresolved,
            q.quads,
            q.triangles,
            q.row_skipped,
            q.fallback,
            q.row_quads,
            q.split3,
        );
    }
    out.push(']');
    out
}

fn push_json_str_array(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, s) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&json_escape(s));
    }
    out.push(']');
}

fn format_fxem_names_json(names: &FxemNames) -> String {
    let mut out = String::with_capacity(64);
    out.push_str("{\"labels\":");
    push_json_str_array(&mut out, &names.labels);
    out.push_str(",\"materials\":");
    push_json_str_array(&mut out, &names.materials);
    out.push_str(",\"tags\":");
    push_json_str_array(&mut out, &names.tags);
    out.push_str(",\"roles\":");
    push_json_str_array(&mut out, &names.roles);
    let _ = write!(out, ",\"tagWords\":{}}}", names.tag_words);
    out
}

fn format_quad_meta_json(
    face_ranges: &[[i32; 2]],
    report: &QuadReport,
    face_quality: &[FaceQuality],
    curved_density: usize,
    names: Option<&FxemNames>,
) -> String {
    let mut ranges = String::from("[");
    for (i, &[lo, hi]) in face_ranges.iter().enumerate() {
        if i > 0 {
            ranges.push(',');
        }
        let _ = write!(ranges, "[{lo},{hi}]");
    }
    ranges.push(']');
    let mut json = format!(
        "{{\"faceRanges\":{},\"report\":{},\"faceQuality\":{},\"curvedDensity\":{}",
        ranges,
        format_quad_report_json(report),
        format_face_quality_json(face_quality),
        curved_density,
    );
    if let Some(n) = names {
        json.push_str(",\"names\":");
        json.push_str(&format_fxem_names_json(n));
    }
    json.push('}');
    json
}

fn encode_quad_result(res: &QuadResult) -> Vec<u8> {
    let names = FxemNames::from_mesh(&res.mesh);
    let fxem = encode_fxem_dense(&res.mesh, &names);
    let json = format_quad_meta_json(
        &res.face_ranges,
        &res.report,
        &res.face_quality,
        res.curved_density,
        None,
    );
    let jb = json.as_bytes();
    let mut w = BinWriter::with_capacity(8 + fxem.len() + jb.len());
    w.push_u32(fxem.len() as u32);
    w.push_u32(jb.len() as u32);
    w.push_bytes(&fxem);
    w.push_bytes(jb);
    w.finish()
}

fn run_quadrangulate(handle: u64, bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let opts = decode_quad_options(bytes)?;
    let res = with_brep_shape(handle, |shape| run_counted(|| quadrangulate(shape, &opts)))
        .ok_or_else(KernelError::invalid_handle)?;
    match res {
        Ok(qr) => Ok((0, encode_quad_result(&qr))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

/// Quadrangulate a retained B-Rep shape into canonical FXEM v1 bytes plus JSON `QuadResult`
/// metadata (`faceRanges`, `report`, `faceQuality`, `curvedDensity`) in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_brep_quad_quadrangulate(
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    finish_status(run_quadrangulate(handle, unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

fn run_quadrangulate_to_mesh(shape_handle: u64, bytes: &[u8]) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let opts = decode_quad_options(bytes)?;
        let res = with_brep_shape(shape_handle, |shape| {
            run_counted(|| quadrangulate(shape, &opts))
        })
        .ok_or_else(KernelError::invalid_handle)?;
        match res {
            Ok(qr) => {
                let names = FxemNames::from_mesh(&qr.mesh);
                let json = format_quad_meta_json(
                    &qr.face_ranges,
                    &qr.report,
                    &qr.face_quality,
                    qr.curved_density,
                    Some(&names),
                );
                let mesh_handle = rt.meshes.insert(qr.mesh).0;
                let jb = json.as_bytes();
                let mut w = BinWriter::with_capacity(12 + jb.len());
                w.push_u64(mesh_handle);
                w.push_u32(jb.len() as u32);
                w.push_bytes(jb);
                rt.last_blob = w.finish();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                Ok(1)
            }
        }
    })
}

/// Quadrangulate a retained B-Rep shape directly into a retained `EditMesh` handle.
/// On `0`, `rt.last_blob` holds `[u64 mesh_handle, u32 json_len, utf8 json]` including `names`.
#[no_mangle]
pub extern "C" fn mk_brep_quad_quadrangulate_to_mesh(
    shape_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    run_quadrangulate_to_mesh(shape_handle, unsafe {
        read_bytes(payload_ptr, payload_len)
    })
}

// ---- 2. Minimum-Cost Perfect Matching (Edmonds' Blossom) ----------------------------------

fn run_matching(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let n = r.u32().ok_or_else(|| malformed("matching"))? as usize;
    let edge_count = r.u32().ok_or_else(|| malformed("matching"))? as usize;
    let edge_bytes = edge_count
        .checked_mul(16)
        .ok_or_else(|| malformed("matching"))?;
    if r.remaining() < edge_bytes {
        return Err(malformed("matching"));
    }
    let mut edges = Vec::with_capacity(edge_count);
    for _ in 0..edge_count {
        let a = r.u32().ok_or_else(|| malformed("matching"))? as usize;
        let b = r.u32().ok_or_else(|| malformed("matching"))? as usize;
        let cost = r.f64().ok_or_else(|| malformed("matching"))?;
        edges.push(MatchEdge { a, b, cost });
    }
    match run_counted(|| min_cost_perfect_matching(n, &edges)) {
        Ok(m) => {
            let mut w = BinWriter::with_capacity(16 + m.mate.len() * 4);
            w.push_u32(m.mate.len() as u32);
            w.push_u32(0);
            w.push_f64(m.total);
            for v in m.mate {
                w.push_u32(v as u32);
            }
            Ok((0, w.finish()))
        }
        Err(failure) => {
            let json = format!(
                "{{\"code\":\"model-partial\",\"message\":\"minimum-cost perfect matching\",\"expected\":\"minimum-cost perfect matching\",\"detail\":{{\"reason\":{}}},\"hint\":null}}",
                json_escape(failure.as_str()),
            );
            Ok((1, json.into_bytes()))
        }
    }
}

/// Minimum-cost perfect matching on a general weighted graph (Edmonds' blossom algorithm).
/// On `0`, `rt.last_blob` holds `[u32 n, u32 0, f64 total, u32 mate[n]]`.
/// On `1`, `rt.last_blob` holds structured error JSON with `detail.reason`.
#[no_mangle]
pub extern "C" fn mk_brep_quad_matching(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_status(run_matching(unsafe { read_bytes(payload_ptr, payload_len) }))
}

// ---- 3. Feature-Constrained 4-RoSy Cross Field --------------------------------------------

fn read_constrained_field_options(
    r: &mut BinReader<'_>,
) -> Result<ConstrainedFieldOptions, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed("constrained_field"))?;
    let face_count = r.u32().ok_or_else(|| malformed("constrained_field"))? as usize;
    let zone_count = r.u32().ok_or_else(|| malformed("constrained_field"))? as usize;
    let reserved = r.u32().ok_or_else(|| malformed("constrained_field"))?;
    if reserved != 0 {
        return Err(malformed("constrained_field"));
    }
    let angle_val = r.f64().ok_or_else(|| malformed("constrained_field"))?;
    let chord_val = r.f64().ok_or_else(|| malformed("constrained_field"))?;
    let crease_val = r.f64().ok_or_else(|| malformed("constrained_field"))?;
    let gutter_val = r.f64().ok_or_else(|| malformed("constrained_field"))?;
    let zone_width_val = r.f64().ok_or_else(|| malformed("constrained_field"))?;
    let max_pin_jump_val = r.f64().ok_or_else(|| malformed("constrained_field"))?;

    let raw_faces = r
        .u32_vec(face_count)
        .ok_or_else(|| malformed("constrained_field"))?;
    r.align8().ok_or_else(|| malformed("constrained_field"))?;

    let mut zones = BTreeMap::new();
    for _ in 0..zone_count {
        let role_len = r.u32().ok_or_else(|| malformed("constrained_field"))? as usize;
        let ci = r.i32().ok_or_else(|| malformed("constrained_field"))?;
        let cj = r.i32().ok_or_else(|| malformed("constrained_field"))?;
        let pad = r.u32().ok_or_else(|| malformed("constrained_field"))?;
        if pad != 0 {
            return Err(malformed("constrained_field"));
        }
        let role = r
            .utf8(role_len)
            .ok_or_else(|| malformed("constrained_field"))?;
        r.align8().ok_or_else(|| malformed("constrained_field"))?;
        zones.insert(role, [ci, cj]);
    }

    let uv = if (flags & CF_OPT_UV) != 0 {
        Some(UvOptions {
            zones,
            gutter: ((flags & CF_OPT_UV_GUTTER) != 0).then_some(gutter_val),
        })
    } else {
        None
    };

    Ok(ConstrainedFieldOptions {
        tessellate: TessellateOptions {
            angle: ((flags & CF_OPT_ANGLE) != 0).then_some(angle_val),
            chord: ((flags & CF_OPT_CHORD) != 0).then_some(chord_val),
            crease: ((flags & CF_OPT_CREASE) != 0).then_some(crease_val),
            uv,
        },
        faces: ((flags & CF_OPT_FACES) != 0)
            .then(|| raw_faces.into_iter().map(|f| f as usize).collect()),
        zone_width: ((flags & CF_OPT_ZONE_WIDTH) != 0).then_some(zone_width_val),
        max_pin_jump_degrees: ((flags & CF_OPT_MAX_PIN_JUMP) != 0).then_some(max_pin_jump_val),
    })
}

fn solve_kind_str(kind: SolveKind) -> &'static str {
    match kind {
        SolveKind::Eigen => "eigen",
        SolveKind::Dirichlet => "dirichlet",
        SolveKind::Aligned => "aligned",
    }
}

fn format_cross_report_json(report: &CrossFieldReport) -> String {
    let mut solves = String::from("[");
    for (i, s) in report.solves.iter().enumerate() {
        if i > 0 {
            solves.push(',');
        }
        let _ = write!(
            solves,
            "{{\"kind\":{},\"triangles\":{},\"iterations\":{},\"residual\":{}}}",
            json_escape(solve_kind_str(s.kind)),
            s.triangles,
            s.iterations,
            json_f64(s.residual),
        );
    }
    solves.push(']');

    let chi_str = match report.chi {
        Some(v) => v.to_string(),
        None => "null".to_string(),
    };
    let index_sum_str = match report.index_sum {
        Some(v) => v.to_string(),
        None => "null".to_string(),
    };
    let zone_json = match &report.zone_pin {
        Some(zp) => format!(
            "{{\"zoneDistance\":{},\"zoneTriangles\":{},\"maxPinJumpDegrees\":{},\"singularitiesInZone\":{}}}",
            json_f64(zp.zone_distance),
            zp.zone_triangles,
            json_f64(zp.max_pin_jump_degrees),
            zp.singularities_in_zone,
        ),
        None => "null".to_string(),
    };

    format!(
        "{{\"splitTriangles\":{},\"featureEdges\":{},\"constrainedTriangles\":{},\"components\":{},\"solves\":{},\"energy\":{},\"chi\":{},\"indexSum\":{},\"indexRounding\":{},\"featureAngleError\":{{\"max\":{},\"samples\":{}}},\"zonePin\":{}}}",
        report.split_triangles,
        report.feature_edges,
        report.constrained_triangles,
        report.components,
        solves,
        json_f64(report.energy),
        chi_str,
        index_sum_str,
        json_f64(report.index_rounding),
        json_f64(report.feature_angle_error.max),
        report.feature_angle_error.samples,
        zone_json,
    )
}

fn format_constrained_report_json(report: &ConstrainedFieldReport) -> String {
    format!(
        "{{\"cross\":{},\"alignedEdges\":{},\"hardSegments\":{},\"zoneDistance\":{},\"zoneTriangles\":{},\"maxPinJumpDegrees\":{},\"singularities\":{},\"singularitiesInZone\":{}}}",
        format_cross_report_json(&report.cross),
        report.aligned_edges,
        report.hard_segments,
        json_f64(report.zone_distance),
        report.zone_triangles,
        json_f64(report.max_pin_jump_degrees),
        report.singularities,
        report.singularities_in_zone,
    )
}

fn encode_constrained_field(cf: &ConstrainedField) -> Vec<u8> {
    let vertex_count = cf.field.mesh.positions.len() / 3;
    let face_count = cf.field.mesh.triangles.len() / 3;
    let site_count = cf.field.normal.len() / 3;
    let site_str = match cf.field.site {
        FieldSite::Face => "face",
        FieldSite::Vertex => "vertex",
    };

    let mut sings = String::from("[");
    for (i, s) in cf.field.singularities.iter().enumerate() {
        if i > 0 {
            sings.push(',');
        }
        let _ = write!(sings, "{{\"at\":{},\"index\":{}}}", s.at, s.index);
    }
    sings.push(']');

    let json = format!(
        "{{\"site\":{},\"vertexCount\":{},\"faceCount\":{},\"siteCount\":{},\"alignedCount\":{},\"hardLoopCount\":{},\"singularities\":{},\"constraints\":{},\"report\":{}}}",
        json_escape(site_str),
        vertex_count,
        face_count,
        site_count,
        cf.aligned.len(),
        cf.hard_loops.len(),
        sings,
        cf.constraints.to_json(),
        format_constrained_report_json(&cf.report),
    );
    let jb = json.as_bytes();

    let extra_zone = if cf.report.cross.zone_pin.is_some() {
        2 * face_count
    } else {
        0
    };
    let bin_cap = (cf.field.mesh.positions.len() + cf.field.normal.len() + cf.field.direction.len())
        * 8
        + (cf.field.mesh.triangles.len()
            + cf.report.cross.split_map.len()
            + cf.face_of.len()
            + (cf.aligned.len() + cf.hard_loops.len()) * 2)
            * 4
        + cf.field.fixed.len()
        + cf.zone.len()
        + extra_zone;

    let mut w = BinWriter::with_capacity(16 + jb.len() + bin_cap);
    w.push_u32(jb.len() as u32);
    w.push_bytes(jb);
    w.pad8();

    w.push_f64_slice(&cf.field.mesh.positions);
    w.push_f64_slice(&cf.field.normal);
    w.push_f64_slice(&cf.field.direction);
    w.push_u32_slice(&cf.field.mesh.triangles);
    w.push_u32_slice(&cf.report.cross.split_map);
    w.push_u32_slice(&cf.face_of);
    for &[a, b] in &cf.aligned {
        w.push_u32(a);
        w.push_u32(b);
    }
    for &[a, b] in &cf.hard_loops {
        w.push_u32(a);
        w.push_u32(b);
    }
    w.push_bytes(&cf.field.fixed);
    w.push_bytes(&cf.zone);
    if let Some(zp) = &cf.report.cross.zone_pin {
        w.push_bytes(&zp.zone);
        w.push_bytes(&zp.added);
    }
    w.finish()
}

fn run_constrained_field(handle: u64, bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let opts = if bytes.is_empty() {
        ConstrainedFieldOptions::default()
    } else {
        let mut r = BinReader::new(bytes);
        read_constrained_field_options(&mut r)?
    };
    let res = with_brep_shape(handle, |shape| {
        run_counted(|| constrained_face_field(shape, &opts))
    })
    .ok_or_else(KernelError::invalid_handle)?;
    match res {
        Ok(cf) => Ok((0, encode_constrained_field(&cf))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

/// Compute a feature-constrained 4-RoSy cross field over selected B-Rep faces.
/// On `0`, `rt.last_blob` holds `[u32 json_len][utf8 json][pad8][packed typed arrays]`.
#[no_mangle]
pub extern "C" fn mk_brep_quad_constrained_field(
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    finish_status(run_constrained_field(handle, unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

// ---- 4. Field-Aligned Trimmed Face Quads --------------------------------------------------

fn decode_field_quads_options(bytes: &[u8]) -> Result<FieldQuadsOptions, KernelError> {
    if bytes.is_empty() {
        return Ok(FieldQuadsOptions::default());
    }
    let mut r = BinReader::new(bytes);
    let flags = r.u32().ok_or_else(|| malformed("field_quads"))?;
    let fallback_tag = r.u32().ok_or_else(|| malformed("field_quads"))?;
    let rows_val = r.u32().ok_or_else(|| malformed("field_quads"))? as usize;
    let max_tris_val = r.u32().ok_or_else(|| malformed("field_quads"))? as usize;
    let spacing_val = r.f64().ok_or_else(|| malformed("field_quads"))?;
    let interior_spacing_val = r.f64().ok_or_else(|| malformed("field_quads"))?;
    let alignment_weight_val = r.f64().ok_or_else(|| malformed("field_quads"))?;
    let sj_floor_val = r.f64().ok_or_else(|| malformed("field_quads"))?;

    let fallback = match fallback_tag {
        FQ_FALLBACK_NONE => None,
        FQ_FALLBACK_TRIANGLES => Some(FieldQuadsFallback::Triangles),
        FQ_FALLBACK_SPLIT3 => Some(FieldQuadsFallback::Split3),
        _ => return Err(malformed("field_quads")),
    };

    let field = if (flags & FQ_OPT_HAS_FIELD) != 0 {
        read_constrained_field_options(&mut r)?
    } else {
        ConstrainedFieldOptions::default()
    };

    Ok(FieldQuadsOptions {
        field,
        spacing: ((flags & FQ_OPT_SPACING) != 0).then_some(spacing_val),
        interior_spacing: ((flags & FQ_OPT_INTERIOR_SPACING) != 0).then_some(interior_spacing_val),
        rows: ((flags & FQ_OPT_ROWS) != 0).then_some(rows_val),
        alignment_weight: ((flags & FQ_OPT_ALIGNMENT_WEIGHT) != 0).then_some(alignment_weight_val),
        sj_floor: ((flags & FQ_OPT_SJ_FLOOR) != 0).then_some(sj_floor_val),
        max_triangles: ((flags & FQ_OPT_MAX_TRIANGLES) != 0).then_some(max_tris_val),
        fallback,
    })
}

fn format_alignment_stats_json(s: &AlignmentStats) -> String {
    format!(
        "{{\"edges\":{},\"mean\":{},\"p95\":{},\"max\":{}}}",
        s.edges,
        json_f64(s.mean),
        json_f64(s.p95),
        json_f64(s.max),
    )
}

fn format_field_quads_meta_json(
    report: &FieldQuadsReport,
    row_quad_count: usize,
    names: Option<&FxemNames>,
) -> String {
    let mut json = format!(
        "{{\"rowQuadCount\":{},\"report\":{{\"quads\":{},\"triangles\":{},\"rowQuads\":{},\"interiorQuads\":{},\"rowsPeeled\":{},\"dominantFallback\":{},\"boundarySamples\":{},\"minSj\":{},\"meanSj\":{},\"irregularVertices\":{},\"alignment\":{{\"all\":{},\"rows\":{},\"loopEdges\":{},\"rungs\":{},\"interior\":{}}}}}",
        row_quad_count,
        report.quads,
        report.triangles,
        report.row_quads,
        report.interior_quads,
        report.rows_peeled,
        report.dominant_fallback,
        report.boundary_samples,
        json_f64(report.min_sj),
        json_f64(report.mean_sj),
        report.irregular_vertices,
        format_alignment_stats_json(&report.alignment.all),
        format_alignment_stats_json(&report.alignment.rows),
        format_alignment_stats_json(&report.alignment.loop_edges),
        format_alignment_stats_json(&report.alignment.rungs),
        format_alignment_stats_json(&report.alignment.interior),
    );
    if let Some(n) = names {
        json.push_str(",\"names\":");
        json.push_str(&format_fxem_names_json(n));
    }
    json.push('}');
    json
}

fn encode_field_quads_result(res: &FieldQuadsResult) -> Vec<u8> {
    let names = FxemNames::from_mesh(&res.mesh);
    let fxem = encode_fxem_dense(&res.mesh, &names);
    let meta_json = format_field_quads_meta_json(&res.report, res.row_quad_count, None);
    let jb = meta_json.as_bytes();
    let field_blob = encode_constrained_field(&res.field);

    let mut w = BinWriter::with_capacity(32 + fxem.len() + jb.len() + field_blob.len());
    w.push_u32(fxem.len() as u32);
    w.push_u32(jb.len() as u32);
    w.push_u32(field_blob.len() as u32);
    w.push_u32(0);
    w.push_bytes(&fxem);
    w.pad8();
    w.push_bytes(jb);
    w.pad8();
    w.push_bytes(&field_blob);
    w.finish()
}

fn run_field_quads(handle: u64, face: u32, bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let opts = decode_field_quads_options(bytes)?;
    let res = with_brep_shape(handle, |shape| {
        run_counted(|| field_quads(shape, face as usize, &opts))
    })
    .ok_or_else(KernelError::invalid_handle)?;
    match res {
        Ok(fq) => Ok((0, encode_field_quads_result(&fq))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

/// Build a field-aligned quad network on one trimmed NURBS or planar face of a retained B-Rep shape.
/// On `0`, `rt.last_blob` holds `[u32 fxem_len, u32 json_len, u32 field_len, u32 0, fxem, pad8, json, pad8, field_blob]`.
#[no_mangle]
pub extern "C" fn mk_brep_quad_field_quads(
    handle: u64,
    face: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    finish_status(run_field_quads(handle, face, unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

fn run_field_quads_to_mesh(shape_handle: u64, face: u32, bytes: &[u8]) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let opts = decode_field_quads_options(bytes)?;
        let res = with_brep_shape(shape_handle, |shape| {
            run_counted(|| field_quads(shape, face as usize, &opts))
        })
        .ok_or_else(KernelError::invalid_handle)?;
        match res {
            Ok(fq) => {
                let names = FxemNames::from_mesh(&fq.mesh);
                let meta_json =
                    format_field_quads_meta_json(&fq.report, fq.row_quad_count, Some(&names));
                let jb = meta_json.as_bytes();
                let field_blob = encode_constrained_field(&fq.field);
                let mesh_handle = rt.meshes.insert(fq.mesh).0;

                let mut w = BinWriter::with_capacity(24 + jb.len() + field_blob.len());
                w.push_u64(mesh_handle);
                w.push_u32(jb.len() as u32);
                w.push_u32(field_blob.len() as u32);
                w.push_bytes(jb);
                w.pad8();
                w.push_bytes(&field_blob);
                rt.last_blob = w.finish();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                Ok(1)
            }
        }
    })
}

/// Build a field-aligned quad network directly into a retained `EditMesh` handle.
/// On `0`, `rt.last_blob` holds `[u64 mesh_handle, u32 json_len, u32 field_len, utf8 json, pad8, field_blob]`
/// where JSON includes `rowQuadCount`, `report`, and `names`.
#[no_mangle]
pub extern "C" fn mk_brep_quad_field_quads_to_mesh(
    shape_handle: u64,
    face: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    run_field_quads_to_mesh(shape_handle, face, unsafe {
        read_bytes(payload_ptr, payload_len)
    })
}

// ---- 5. Fail-Closed Owned-Vertex Laplacian Relaxation -------------------------------------

fn run_relax_owned(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let quad_count = r.u32().ok_or_else(|| malformed("relax_owned"))? as usize;
    let owned_count = r.u32().ok_or_else(|| malformed("relax_owned"))? as usize;
    let pos_count = r.u32().ok_or_else(|| malformed("relax_owned"))? as usize;
    let reserved = r.u32().ok_or_else(|| malformed("relax_owned"))?;
    if reserved != 0 {
        return Err(malformed("relax_owned"));
    }

    let quad_bytes = quad_count
        .checked_mul(16)
        .ok_or_else(|| malformed("relax_owned"))?;
    if r.remaining() < quad_bytes {
        return Err(malformed("relax_owned"));
    }
    let mut quads = Vec::with_capacity(quad_count);
    for _ in 0..quad_count {
        quads.push([
            r.i32().ok_or_else(|| malformed("relax_owned"))?,
            r.i32().ok_or_else(|| malformed("relax_owned"))?,
            r.i32().ok_or_else(|| malformed("relax_owned"))?,
            r.i32().ok_or_else(|| malformed("relax_owned"))?,
        ]);
    }

    let owned = r
        .i32_vec(owned_count)
        .ok_or_else(|| malformed("relax_owned"))?;
    r.align8().ok_or_else(|| malformed("relax_owned"))?;

    let pos_bytes = pos_count
        .checked_mul(32)
        .ok_or_else(|| malformed("relax_owned"))?;
    if r.remaining() < pos_bytes {
        return Err(malformed("relax_owned"));
    }
    let mut positions: BTreeMap<i32, P3> = BTreeMap::new();
    for _ in 0..pos_count {
        let id = r.i32().ok_or_else(|| malformed("relax_owned"))?;
        let pad = r.u32().ok_or_else(|| malformed("relax_owned"))?;
        if pad != 0 {
            return Err(malformed("relax_owned"));
        }
        let p = r.p3().ok_or_else(|| malformed("relax_owned"))?;
        positions.insert(id, p);
    }

    for q in &quads {
        for &v in q {
            if !positions.contains_key(&v) {
                return Err(KernelError::invalid_value(
                    "positions",
                    "missing vertex position for quad vertex",
                ));
            }
        }
    }

    let moved = relax_owned(&quads, &owned, |v| positions[&v], scaled_jacobian);
    let mut w = BinWriter::with_capacity(8 + moved.len() * 32);
    w.push_u32(moved.len() as u32);
    w.push_u32(0);
    for (id, p) in moved {
        w.push_i32(id);
        w.push_u32(0);
        w.push_p3(p);
    }
    Ok((0, w.finish()))
}

/// Fail-closed Laplacian relaxation of interior quad vertices owned by a single source face.
/// On `0`, `rt.last_blob` holds `[u32 count, u32 0, (i32 id, u32 0, f64 x, f64 y, f64 z)[count]]`.
#[no_mangle]
pub extern "C" fn mk_brep_quad_relax_owned(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_status(run_relax_owned(unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::{insert_brep_shape, mk_brep_free};
    use forgeax_modeling_kernel::brep::boolean::{boolean_solids, BooleanOp};
    use forgeax_modeling_kernel::brep::build::{
        build_box, build_cylinder, BoxOptions, CylinderOptions,
    };
    use forgeax_modeling_kernel::brep::surfaces::{make_frame, surface_point};
    use forgeax_modeling_kernel::brep::types::{
        BrepShape, Coedge, Curve, Edge, Face, Loop, PCurve, Shell, Surface, Vertex,
    };
    use forgeax_modeling_kernel::brep::vec::{P2, TWO_PI};
    use forgeax_modeling_kernel::dmath::{cos, sin};
    use forgeax_modeling_kernel::uv::fxem::decode_fxem;

    fn make_quad_payload(
        flags: u32,
        source: u8,
        trimmed: u8,
        size: f64,
        crease: f64,
    ) -> Vec<u8> {
        let mut w = BinWriter::with_capacity(24);
        w.push_u32(flags);
        w.buf.push(source);
        w.buf.push(trimmed);
        w.buf.extend_from_slice(&0u16.to_le_bytes());
        w.push_f64(size);
        w.push_f64(crease);
        w.finish()
    }

    fn single_holed_plate() -> BrepShape {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let plane = Surface::Plane { frame };

        let mut vertices = Vec::new();
        let mut curves = Vec::new();
        let mut edges = Vec::new();
        let mut coedges = Vec::new();

        let outer_uv: [P2; 4] = [[0.0, 0.0], [20.0, 0.0], [20.0, 20.0], [0.0, 20.0]];
        for &[u, v] in &outer_uv {
            vertices.push(Vertex {
                p: surface_point(&plane, u, v),
                tol: 1e-6,
            });
        }
        for k in 0..4 {
            let a = outer_uv[k];
            let b = outer_uv[(k + 1) % 4];
            let p0 = surface_point(&plane, a[0], a[1]);
            let p1 = surface_point(&plane, b[0], b[1]);
            let ci = curves.len() as i32;
            curves.push(Curve::Line {
                o: p0,
                d: [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]],
            });
            let ei = edges.len();
            edges.push(Edge {
                curve: ci,
                t0: 0.0,
                t1: 1.0,
                v0: k,
                v1: (k + 1) % 4,
                tol: 1e-6,
            });
            coedges.push(Coedge {
                edge: ei,
                reversed: false,
                pcurve: PCurve::Line {
                    o: a,
                    d: [b[0] - a[0], b[1] - a[1]],
                },
            });
        }

        let h_n = 8usize;
        let h_base = vertices.len();
        let h_uv: Vec<P2> = (0..h_n)
            .map(|k| {
                let ang = -((k as f64) * TWO_PI / (h_n as f64));
                [10.0 + 3.0 * cos(ang), 10.0 + 3.0 * sin(ang)]
            })
            .collect();
        for &[u, v] in &h_uv {
            vertices.push(Vertex {
                p: surface_point(&plane, u, v),
                tol: 1e-6,
            });
        }
        let mut h_coedges = Vec::with_capacity(h_n);
        for k in 0..h_n {
            let a = h_uv[k];
            let b = h_uv[(k + 1) % h_n];
            let p0 = surface_point(&plane, a[0], a[1]);
            let p1 = surface_point(&plane, b[0], b[1]);
            let ci = curves.len() as i32;
            curves.push(Curve::Line {
                o: p0,
                d: [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]],
            });
            let ei = edges.len();
            edges.push(Edge {
                curve: ci,
                t0: 0.0,
                t1: 1.0,
                v0: h_base + k,
                v1: h_base + (k + 1) % h_n,
                tol: 1e-6,
            });
            let co_idx = coedges.len();
            coedges.push(Coedge {
                edge: ei,
                reversed: false,
                pcurve: PCurve::Line {
                    o: a,
                    d: [b[0] - a[0], b[1] - a[1]],
                },
            });
            h_coedges.push(co_idx);
        }

        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces: vec![plane],
            edges,
            coedges,
            loops: vec![
                Loop {
                    coedges: vec![0, 1, 2, 3],
                    outer: true,
                },
                Loop {
                    coedges: h_coedges,
                    outer: false,
                },
            ],
            faces: vec![Face {
                surface: 0,
                loops: vec![0, 1],
                reversed: false,
                label: "plate".to_string(),
                role: "top".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    #[test]
    fn quadrangulate_roundtrip_and_errors() {
        let bx = build_box(&BoxOptions {
            size: [4.0, 2.0, 2.0],
            ..Default::default()
        })
        .unwrap();
        let h = insert_brep_shape(bx);

        let payload = make_quad_payload(0, QUAD_SOURCE_ANALYTIC, TRIMMED_MODE_BLOSSOM, 1.0, 0.0);
        let (st, blob) = run_quadrangulate(h, &payload).unwrap();
        assert_eq!(st, 0);

        let mut r = BinReader::new(&blob);
        let fxem_len = r.u32().unwrap() as usize;
        let json_len = r.u32().unwrap() as usize;
        let fxem_bytes = r.take(fxem_len).unwrap();
        let json_str = r.utf8(json_len).unwrap();
        let mesh = decode_fxem(fxem_bytes).unwrap();
        assert_eq!(mesh.face_count(), 40);
        assert!(json_str.contains("\"quads\":40"));
        assert!(json_str.contains("\"triangles\":0"));
        assert!(json_str.contains("\"curvedDensity\":1"));

        // Domain error: bad size
        let bad_size = make_quad_payload(0, QUAD_SOURCE_ANALYTIC, TRIMMED_MODE_BLOSSOM, -1.0, 0.0);
        let (st_bad, err_blob) = run_quadrangulate(h, &bad_size).unwrap();
        assert_eq!(st_bad, 1);
        assert!(String::from_utf8(err_blob)
            .unwrap()
            .contains("\"brep\":\"brep-bad-argument\""));

        // Domain error: unsupported source
        let bad_src = make_quad_payload(0, QUAD_SOURCE_CUT, TRIMMED_MODE_BLOSSOM, 1.0, 0.0);
        let (st_src, src_blob) = run_quadrangulate(h, &bad_src).unwrap();
        assert_eq!(st_src, 1);
        assert!(String::from_utf8(src_blob)
            .unwrap()
            .contains("\"brep\":\"brep-quad-unsupported-source\""));

        // Invalid handle returns KernelError
        assert_eq!(mk_brep_free(h), 0);
        assert!(run_quadrangulate(h, &payload).is_err());
    }

    #[test]
    fn matching_blossom_roundtrip_and_failures() {
        // 6-vertex graph with a 5-cycle + chord (exercises odd-cycle blossom contraction)
        let edges = [
            (0u32, 1u32, 1.0f64),
            (1, 2, 1.0),
            (2, 3, 1.0),
            (3, 4, 1.0),
            (4, 0, 1.0),
            (2, 5, 1.0),
            (0, 5, 5.0),
            (3, 5, 5.0),
        ];
        let mut w = BinWriter::with_capacity(8 + edges.len() * 16);
        w.push_u32(6);
        w.push_u32(edges.len() as u32);
        for (a, b, c) in edges {
            w.push_u32(a);
            w.push_u32(b);
            w.push_f64(c);
        }
        let (st, blob) = run_matching(&w.finish()).unwrap();
        assert_eq!(st, 0);
        let mut r = BinReader::new(&blob);
        assert_eq!(r.u32().unwrap(), 6);
        assert_eq!(r.u32().unwrap(), 0);
        let total = r.f64().unwrap();
        let mate = r.u32_vec(6).unwrap();
        assert!((total - 3.0).abs() < 1e-12);
        for (v, &u) in mate.iter().enumerate() {
            assert_eq!(mate[u as usize] as usize, v);
        }

        // Odd n -> no-perfect-matching
        let mut wo = BinWriter::with_capacity(8);
        wo.push_u32(3);
        wo.push_u32(0);
        let (sto, blobo) = run_matching(&wo.finish()).unwrap();
        assert_eq!(sto, 1);
        assert!(String::from_utf8(blobo)
            .unwrap()
            .contains("\"reason\":\"no-perfect-matching\""));

        // Self-loop -> bad-edge
        let mut wb = BinWriter::with_capacity(24);
        wb.push_u32(2);
        wb.push_u32(1);
        wb.push_u32(0);
        wb.push_u32(0);
        wb.push_f64(1.0);
        let (stb, blobb) = run_matching(&wb.finish()).unwrap();
        assert_eq!(stb, 1);
        assert!(String::from_utf8(blobb)
            .unwrap()
            .contains("\"reason\":\"bad-edge\""));
    }

    #[test]
    fn constrained_field_and_field_quads_roundtrip() {
        // Boolean holed plate for constrained_field
        let bx = build_box(&BoxOptions {
            size: [4.0, 4.0, 1.0],
            ..Default::default()
        })
        .unwrap();
        let cyl = build_cylinder(&CylinderOptions {
            radius: 0.6,
            height: 3.0,
            ..Default::default()
        })
        .unwrap();
        let plate = boolean_solids(&bx, &cyl, BooleanOp::Difference).unwrap();
        let holed_face = (0..plate.faces.len())
            .find(|&f| plate.faces[f].loops.len() > 1)
            .expect("holed face") as u32;
        let hp = insert_brep_shape(plate);

        let mut wcf = BinWriter::with_capacity(80);
        wcf.push_u32(CF_OPT_FACES | CF_OPT_ZONE_WIDTH);
        wcf.push_u32(1); // face_count
        wcf.push_u32(0); // zone_count
        wcf.push_u32(0); // reserved
        wcf.push_f64(0.0); // angle
        wcf.push_f64(0.0); // chord
        wcf.push_f64(0.0); // crease
        wcf.push_f64(0.0); // uv_gutter
        wcf.push_f64(1.0); // zone_width
        wcf.push_f64(0.0); // max_pin_jump_degrees
        wcf.push_u32(holed_face);
        wcf.pad8();

        let (st, cf_blob) = run_constrained_field(hp, &wcf.finish()).unwrap();
        assert_eq!(st, 0);
        let mut r = BinReader::new(&cf_blob);
        let jlen = r.u32().unwrap() as usize;
        let json = r.utf8(jlen).unwrap();
        assert!(json.contains("\"site\":\"face\""));
        assert!(json.contains("\"singularitiesInZone\":0"));
        assert!(json.contains("\"constraints\":{"));
        assert_eq!(mk_brep_free(hp), 0);

        // Single holed plate for field_quads
        let single = single_holed_plate();
        let hs = insert_brep_shape(single);

        let mut wfq = BinWriter::with_capacity(64);
        wfq.push_u32(FQ_OPT_SPACING | FQ_OPT_ROWS);
        wfq.push_u32(FQ_FALLBACK_TRIANGLES);
        wfq.push_u32(1); // rows
        wfq.push_u32(0); // max_triangles
        wfq.push_f64(3.0); // spacing
        wfq.push_f64(0.0); // interior_spacing
        wfq.push_f64(0.0); // alignment_weight
        wfq.push_f64(0.0); // sj_floor

        let (st_fq, fq_blob) = run_field_quads(hs, 0, &wfq.finish()).unwrap();
        assert_eq!(st_fq, 0);
        let mut rfq = BinReader::new(&fq_blob);
        let fxem_len = rfq.u32().unwrap() as usize;
        let json_len = rfq.u32().unwrap() as usize;
        let field_len = rfq.u32().unwrap() as usize;
        assert_eq!(rfq.u32().unwrap(), 0);
        let fxem = rfq.take(fxem_len).unwrap();
        rfq.align8().unwrap();
        let meta_json = rfq.utf8(json_len).unwrap();
        rfq.align8().unwrap();
        let field_bytes = rfq.take(field_len).unwrap();

        let mesh = decode_fxem(fxem).unwrap();
        assert!(mesh.face_count() > 0);
        assert!(meta_json.contains("\"rowsPeeled\":1"));
        assert!(meta_json.contains("\"alignment\":{"));
        let mut rf = BinReader::new(field_bytes);
        let fjlen = rf.u32().unwrap() as usize;
        let fjson = rf.utf8(fjlen).unwrap();
        assert!(fjson.contains("\"site\":\"face\""));

        // Domain error: unknown face
        let (st_unk, unk_blob) = run_field_quads(hs, 99, &[]).unwrap();
        assert_eq!(st_unk, 1);
        assert!(String::from_utf8(unk_blob)
            .unwrap()
            .contains("\"reason\":\"unknown-face\""));

        assert_eq!(mk_brep_free(hs), 0);
    }

    #[test]
    fn relax_owned_moves_perturbed_center_vertex() {
        // 2x2 grid on [0,2]x[0,2], center vertex 4 perturbed to (0.6, 0.7, 0.0)
        let pts: [(i32, P3); 9] = [
            (0, [0.0, 0.0, 0.0]),
            (1, [1.0, 0.0, 0.0]),
            (2, [2.0, 0.0, 0.0]),
            (3, [0.0, 1.0, 0.0]),
            (4, [0.6, 0.7, 0.0]),
            (5, [2.0, 1.0, 0.0]),
            (6, [0.0, 2.0, 0.0]),
            (7, [1.0, 2.0, 0.0]),
            (8, [2.0, 2.0, 0.0]),
        ];
        let quads: [[i32; 4]; 4] = [[0, 1, 4, 3], [1, 2, 5, 4], [3, 4, 7, 6], [4, 5, 8, 7]];
        let mut w = BinWriter::with_capacity(16 + 4 * 16 + 8 + 9 * 32);
        w.push_u32(4); // quad_count
        w.push_u32(1); // owned_count
        w.push_u32(9); // pos_count
        w.push_u32(0); // reserved
        for q in quads {
            for v in q {
                w.push_i32(v);
            }
        }
        w.push_i32(4);
        w.pad8();
        for (id, p) in pts {
            w.push_i32(id);
            w.push_u32(0);
            w.push_p3(p);
        }

        let (st, blob) = run_relax_owned(&w.finish()).unwrap();
        assert_eq!(st, 0);
        let mut r = BinReader::new(&blob);
        assert_eq!(r.u32().unwrap(), 1);
        assert_eq!(r.u32().unwrap(), 0);
        assert_eq!(r.i32().unwrap(), 4);
        assert_eq!(r.u32().unwrap(), 0);
        let p = r.p3().unwrap();
        assert!((p[0] - 1.0).abs() < 1e-6);
        assert!((p[1] - 1.0).abs() < 1e-6);
        assert!(p[2].abs() < 1e-12);
    }

    #[test]
    fn quadrangulate_and_field_quads_to_mesh_roundtrip() {
        use crate::{mk_mesh_dispose, RT};

        // 1. quadrangulate_to_mesh
        let bx = build_box(&BoxOptions {
            size: [4.0, 2.0, 2.0],
            ..Default::default()
        })
        .unwrap();
        let hbox = insert_brep_shape(bx);
        let payload = make_quad_payload(0, QUAD_SOURCE_ANALYTIC, TRIMMED_MODE_BLOSSOM, 1.0, 0.0);
        assert_eq!(run_quadrangulate_to_mesh(hbox, &payload), 0);
        let qblob = RT.with(|rt| rt.borrow().last_blob.clone());
        let mut qr = BinReader::new(&qblob);
        let qmesh_handle = qr.u64().unwrap();
        let qjson_len = qr.u32().unwrap() as usize;
        let qjson = qr.utf8(qjson_len).unwrap();
        assert_eq!(qr.remaining(), 0);
        assert!(qjson.contains("\"quads\":40"));
        assert!(qjson.contains("\"names\":{\"labels\":["));
        let qfaces = RT.with(|rt| rt.borrow().mesh(qmesh_handle).unwrap().face_count());
        assert_eq!(qfaces, 40);
        assert_eq!(mk_mesh_dispose(qmesh_handle), 0);

        // Domain error status 1
        let bad_size = make_quad_payload(0, QUAD_SOURCE_ANALYTIC, TRIMMED_MODE_BLOSSOM, -1.0, 0.0);
        assert_eq!(run_quadrangulate_to_mesh(hbox, &bad_size), 1);

        assert_eq!(mk_brep_free(hbox), 0);
        assert!(run_quadrangulate_to_mesh(hbox, &payload) < 0);

        // 2. field_quads_to_mesh
        let single = single_holed_plate();
        let hs = insert_brep_shape(single);
        let mut wfq = BinWriter::with_capacity(64);
        wfq.push_u32(FQ_OPT_SPACING | FQ_OPT_ROWS);
        wfq.push_u32(FQ_FALLBACK_TRIANGLES);
        wfq.push_u32(1);
        wfq.push_u32(0);
        wfq.push_f64(3.0);
        wfq.push_f64(0.0);
        wfq.push_f64(0.0);
        wfq.push_f64(0.0);
        let fq_payload = wfq.finish();
        assert_eq!(run_field_quads_to_mesh(hs, 0, &fq_payload), 0);
        let fqblob = RT.with(|rt| rt.borrow().last_blob.clone());
        let mut fr = BinReader::new(&fqblob);
        let fmesh_handle = fr.u64().unwrap();
        let fjson_len = fr.u32().unwrap() as usize;
        let field_len = fr.u32().unwrap() as usize;
        let fjson = fr.utf8(fjson_len).unwrap();
        fr.align8().unwrap();
        let field_bytes = fr.take(field_len).unwrap();
        assert_eq!(fr.remaining(), 0);
        assert!(fjson.contains("\"rowsPeeled\":1"));
        assert!(fjson.contains("\"names\":{\"labels\":["));
        assert!(fjson.contains("\"materials\":[\"Default\"]"));
        let mut cfr = BinReader::new(field_bytes);
        let cf_jlen = cfr.u32().unwrap() as usize;
        let cf_json = cfr.utf8(cf_jlen).unwrap();
        assert!(cf_json.contains("\"site\":\"face\""));
        let ffaces = RT.with(|rt| rt.borrow().mesh(fmesh_handle).unwrap().face_count());
        let (st_fxem, fxem_blob) = run_field_quads(hs, 0, &fq_payload).unwrap();
        assert_eq!(st_fxem, 0);
        let fxem_len = u32::from_le_bytes(fxem_blob[0..4].try_into().unwrap()) as usize;
        let fxem_mesh = decode_fxem(&fxem_blob[16..16 + fxem_len]).unwrap();
        assert_eq!(ffaces, fxem_mesh.face_count());
        assert_eq!(mk_mesh_dispose(fmesh_handle), 0);

        // Domain error: unknown face
        assert_eq!(run_field_quads_to_mesh(hs, 99, &[]), 1);

        assert_eq!(mk_brep_free(hs), 0);
        assert!(run_field_quads_to_mesh(hs, 0, &fq_payload) < 0);
    }
}
