//! Zero-copy C-ABI WASM exports for Sweep/Loft preparation (`ops/sweep_prep.rs`)
//! and 2D Drawing even-odd fill, hatch, and segment chaining (`drawing/mod.rs`).
//!
//! Status convention for `-> i32` exports:
//! - `0`: succeeded (`rt.last_blob` holds little-endian binary or UTF-8 JSON output)
//! - `1`: domain/validation/budget error (`rt.last_blob` holds structured error JSON)
//! - `< 0`: kernel/FFI error (`rt.last_error_*` holds `KernelError`)

use std::fmt::Write as _;

use forgeax_modeling_kernel::drawing::{
    chain_segments, even_odd_fill, even_odd_hatch, DrawingError, FILL_WORK_LIMIT,
};
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::mesh::geom::Vec3;
use forgeax_modeling_kernel::ops::sweep_prep::{
    check_tube_overlaps, prepare_loft_rows, CapFrame, LoftMatchMode, OverlapHit, SweepPrepError,
};

use crate::kernel_status;

// ---- Wire Constants -----------------------------------------------------------------------

const FLAG_SWEEP_CLOSED: u32 = 1 << 0;
const FLAG_SWEEP_HAS_ARC: u32 = 1 << 1;

const FLAG_LOFT_CLOSED: u32 = 1 << 0;
const FLAG_LOFT_MATCH_INDEX: u32 = 1 << 1;
const FLAG_LOFT_CAPS: u32 = 1 << 2;

// ---- Low-Level Memory & Binary Codec Helpers ----------------------------------------------

#[inline]
unsafe fn read_bytes<'a>(ptr: u32, len: u32) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u8, len as usize)
    }
}

fn read_segments_unaligned(seg_ptr: u32, seg_count: u32) -> Result<Vec<[f64; 4]>, KernelError> {
    let count = seg_count as usize;
    if count == 0 {
        return Ok(Vec::new());
    }
    if seg_ptr == 0 {
        return Err(KernelError::invalid_value(
            "segments",
            "null pointer with non-zero segment count",
        ));
    }
    let byte_len = count
        .checked_mul(32)
        .ok_or_else(|| KernelError::invalid_value("segments", "segment byte length overflow"))?;
    let raw = unsafe { std::slice::from_raw_parts(seg_ptr as *const u8, byte_len) };
    let mut out = Vec::with_capacity(count);
    for chunk in raw.chunks_exact(32) {
        let mut seg = [0.0f64; 4];
        for k in 0..4 {
            let b = &chunk[k * 8..(k + 1) * 8];
            let v = f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
            if !v.is_finite() {
                return Err(KernelError::invalid_value(
                    "segments",
                    "segment coordinates must be finite",
                ));
            }
            seg[k] = v;
        }
        out.push(seg);
    }
    Ok(out)
}

fn malformed(field: &'static str) -> KernelError {
    KernelError::invalid_value(field, "malformed binary payload")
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

    fn vec3(&mut self) -> Option<Vec3> {
        Some([self.f64()?, self.f64()?, self.f64()?])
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

    fn push_u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    fn push_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_i32(&mut self, v: i32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_vec3(&mut self, v: Vec3) {
        self.push_f64(v[0]);
        self.push_f64(v[1]);
        self.push_f64(v[2]);
    }

    fn push_cap_frame(&mut self, frame: CapFrame) {
        self.push_vec3(frame.centroid);
        self.push_vec3(frame.normal);
        self.push_vec3(frame.e1);
        self.push_vec3(frame.e2);
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

// ---- Minimal JSON Formatting Helpers ------------------------------------------------------

fn write_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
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
}

fn write_json_f64(out: &mut String, v: f64) {
    if v.is_finite() {
        let _ = write!(out, "{v}");
    } else if v.is_nan() {
        out.push_str("\"NaN\"");
    } else if v.is_sign_positive() {
        out.push_str("\"Infinity\"");
    } else {
        out.push_str("\"-Infinity\"");
    }
}

fn write_json_vec3(out: &mut String, v: Vec3) {
    out.push('[');
    write_json_f64(out, v[0]);
    out.push(',');
    write_json_f64(out, v[1]);
    out.push(',');
    write_json_f64(out, v[2]);
    out.push(']');
}

fn encode_overlap_hits_json(hits: &[OverlapHit]) -> Vec<u8> {
    if hits.is_empty() {
        return b"null".to_vec();
    }
    let first = hits[0];
    let mut out = String::with_capacity(96 + hits.len() * 48);
    let _ = write!(out, "{{\"spanA\":{},\"spanB\":{},\"point\":", first.span_a, first.span_b);
    write_json_vec3(&mut out, first.point);
    out.push_str(",\"spans\":[");
    for (idx, h) in hits.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        let _ = write!(out, "[{},{}]", h.span_a, h.span_b);
    }
    out.push_str("],\"at\":[");
    for (idx, h) in hits.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        write_json_vec3(&mut out, h.point);
    }
    out.push_str("]}");
    out.into_bytes()
}

fn encode_sweep_error_json(err: &SweepPrepError) -> Vec<u8> {
    let mut out = String::with_capacity(128);
    out.push_str("{\"code\":");
    write_json_str(&mut out, err.code.as_str());
    out.push_str(",\"expected\":");
    write_json_str(&mut out, &err.expected);
    out.push_str(",\"detail\":");
    out.push_str(&err.detail_json);
    out.push_str(",\"hint\":");
    match &err.hint {
        Some(h) => write_json_str(&mut out, h),
        None => out.push_str("null"),
    }
    out.push('}');
    out.into_bytes()
}

fn encode_drawing_error_json(err: &DrawingError) -> Vec<u8> {
    let mut out = String::with_capacity(128);
    out.push_str("{\"code\":");
    write_json_str(&mut out, err.code.as_str());
    out.push_str(",\"expected\":");
    write_json_str(&mut out, &err.expected);
    out.push_str(",\"detail\":");
    out.push_str(&err.detail_json);
    out.push_str(",\"hint\":null}");
    out.into_bytes()
}

fn finish_binary(res: Result<Vec<u8>, KernelError>) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        rt.last_blob = res?;
        Ok(0)
    })
}

fn finish_domain(res: Result<(i32, Vec<u8>), KernelError>) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let (status, blob) = res?;
        rt.last_blob = blob;
        Ok(status)
    })
}

// ---- 1. Sweep Overlap Check ---------------------------------------------------------------

fn run_sweep_overlap_check(raw: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(raw);
    let row_count = r.u32().ok_or_else(|| malformed("sweep_overlap"))? as usize;
    let ring_len = r.u32().ok_or_else(|| malformed("sweep_overlap"))? as usize;
    let flags = r.u32().ok_or_else(|| malformed("sweep_overlap"))?;
    if (flags & !(FLAG_SWEEP_CLOSED | FLAG_SWEEP_HAS_ARC)) != 0 {
        return Err(malformed("sweep_overlap"));
    }
    let max_hits = r.u32().ok_or_else(|| malformed("sweep_overlap"))? as usize;
    let tol = r.f64().ok_or_else(|| malformed("sweep_overlap"))?;
    if !tol.is_finite() || tol < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance must be finite and >= 0",
        ));
    }

    let closed = (flags & FLAG_SWEEP_CLOSED) != 0;
    let has_arc = (flags & FLAG_SWEEP_HAS_ARC) != 0;

    let total_verts = row_count
        .checked_mul(ring_len)
        .ok_or_else(|| malformed("sweep_overlap"))?;
    let pos_bytes = total_verts
        .checked_mul(24)
        .ok_or_else(|| malformed("sweep_overlap"))?;
    let arc_bytes = if has_arc {
        16usize
            .checked_add(
                row_count
                    .checked_mul(8)
                    .ok_or_else(|| malformed("sweep_overlap"))?,
            )
            .ok_or_else(|| malformed("sweep_overlap"))?
    } else {
        0
    };
    let expected = pos_bytes
        .checked_add(arc_bytes)
        .ok_or_else(|| malformed("sweep_overlap"))?;
    if r.remaining() != expected {
        return Err(malformed("sweep_overlap"));
    }

    let mut rows: Vec<Vec<Vec3>> = Vec::with_capacity(row_count);
    for _ in 0..row_count {
        let mut ring = Vec::with_capacity(ring_len);
        for _ in 0..ring_len {
            let p = r.vec3().ok_or_else(|| malformed("sweep_overlap"))?;
            if !p[0].is_finite() || !p[1].is_finite() || !p[2].is_finite() {
                return Err(KernelError::invalid_value(
                    "positions",
                    "tube positions must be finite",
                ));
            }
            ring.push(p);
        }
        rows.push(ring);
    }

    let (station_s, total_length, radius) = if has_arc {
        let total = r.f64().ok_or_else(|| malformed("sweep_overlap"))?;
        let rad = r.f64().ok_or_else(|| malformed("sweep_overlap"))?;
        if !total.is_finite() || total < 0.0 || !rad.is_finite() || rad < 0.0 {
            return Err(KernelError::invalid_value(
                "arcParams",
                "total length and radius must be finite and >= 0",
            ));
        }
        let mut s_vals = Vec::with_capacity(row_count);
        for _ in 0..row_count {
            let sv = r.f64().ok_or_else(|| malformed("sweep_overlap"))?;
            if !sv.is_finite() {
                return Err(KernelError::invalid_value(
                    "stationS",
                    "station arc lengths must be finite",
                ));
            }
            s_vals.push(sv);
        }
        (Some(s_vals), Some(total), Some(rad))
    } else {
        (None, None, None)
    };

    let hits = check_tube_overlaps(
        &rows,
        closed,
        tol,
        station_s.as_deref(),
        total_length,
        radius,
        max_hits,
    );
    Ok(encode_overlap_hits_json(&hits))
}

/// Sweep-and-prune broadphase + exact triangle overlap check for a swept tube.
///
/// Input payload layout (little-endian):
/// `[u32 row_count, u32 ring_len, u32 flags, u32 max_hits, f64 tol, f64 positions[row_count * ring_len * 3], (optional when flags & 2: f64 total, f64 radius, f64 station_s[row_count])]`.
///
/// Output blob (`rt.last_blob`): UTF-8 JSON `null` or `{"spanA":...,"spanB":...,"point":[x,y,z],"spans":[[a,b],...],"at":[[x,y,z],...]}`.
#[no_mangle]
pub extern "C" fn mk_sweep_overlap_check(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_binary(run_sweep_overlap_check(unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

// ---- 2. Loft Row Preparation --------------------------------------------------------------

fn run_loft_prepare_rows(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let profile_count = r.u32().ok_or_else(|| malformed("loft_prepare"))? as usize;
    let flags = r.u32().ok_or_else(|| malformed("loft_prepare"))?;
    if (flags & !(FLAG_LOFT_CLOSED | FLAG_LOFT_MATCH_INDEX | FLAG_LOFT_CAPS)) != 0 {
        return Err(malformed("loft_prepare"));
    }
    let segments = r.u32().ok_or_else(|| malformed("loft_prepare"))? as usize;
    let reserved = r.u32().ok_or_else(|| malformed("loft_prepare"))?;
    if reserved != 0 {
        return Err(malformed("loft_prepare"));
    }
    let sharp_angle_deg = r.f64().ok_or_else(|| malformed("loft_prepare"))?;
    let tolerance = r.f64().ok_or_else(|| malformed("loft_prepare"))?;
    if !tolerance.is_finite() || tolerance < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance must be finite and >= 0",
        ));
    }

    let mut lens = Vec::with_capacity(profile_count);
    let mut total_pts = 0usize;
    for _ in 0..profile_count {
        let len = r.u32().ok_or_else(|| malformed("loft_prepare"))? as usize;
        total_pts = total_pts
            .checked_add(len)
            .ok_or_else(|| malformed("loft_prepare"))?;
        lens.push(len);
    }
    let expected_coord_bytes = total_pts
        .checked_mul(24)
        .ok_or_else(|| malformed("loft_prepare"))?;
    if r.remaining() != expected_coord_bytes {
        return Err(malformed("loft_prepare"));
    }

    let mut profiles: Vec<Vec<Vec3>> = Vec::with_capacity(profile_count);
    for len in lens {
        let mut prof = Vec::with_capacity(len);
        for _ in 0..len {
            prof.push(r.vec3().ok_or_else(|| malformed("loft_prepare"))?);
        }
        profiles.push(prof);
    }

    let closed = (flags & FLAG_LOFT_CLOSED) != 0;
    let match_mode = if (flags & FLAG_LOFT_MATCH_INDEX) != 0 {
        LoftMatchMode::Index
    } else {
        LoftMatchMode::ArcLength
    };
    let caps = (flags & FLAG_LOFT_CAPS) != 0;

    match prepare_loft_rows(
        &profiles,
        closed,
        caps,
        match_mode,
        segments,
        sharp_angle_deg,
        tolerance,
    ) {
        Ok(prep) => {
            let row_count = prep.rows.len();
            let ring_len = prep.rows.first().map_or(0, Vec::len);
            let span_count = prep.sharp_columns.len();
            let u_len = prep.u.len();
            let v_len = prep.v.len();
            let section_count = prep.turns.len();
            let cap = 24
                + row_count * ring_len * 24
                + (u_len + v_len) * 8
                + row_count * 4
                + section_count * ring_len * 8
                + span_count * ring_len
                + 192;
            let mut w = BinWriter::with_capacity(cap);
            w.push_u32(row_count as u32);
            w.push_u32(ring_len as u32);
            w.push_u32(span_count as u32);
            w.push_u32(u_len as u32);
            w.push_u32(v_len as u32);
            w.push_u32(section_count as u32);
            for row in &prep.rows {
                for &p in row {
                    w.push_vec3(p);
                }
            }
            for &u_val in &prep.u {
                w.push_f64(u_val);
            }
            for &v_val in &prep.v {
                w.push_f64(v_val);
            }
            for &ro in &prep.row_of {
                w.push_i32(ro);
            }
            for t_row in &prep.turns {
                for &ang in t_row {
                    w.push_f64(ang);
                }
            }
            for s_row in &prep.sharp_columns {
                for &flag in s_row {
                    w.push_u8(u8::from(flag));
                }
            }
            w.push_cap_frame(prep.start_frame);
            w.push_cap_frame(prep.end_frame);
            Ok((0, w.finish()))
        }
        Err(domain_err) => Ok((1, encode_sweep_error_json(&domain_err))),
    }
}

/// Full loft section validation, rotational alignment, arc-length matching,
/// Catmull-Rom row interpolation, UV coordinates, sharp column flags, and cap frames.
///
/// Status `0`: binary blob; status `1`: structured domain error JSON; `< 0`: FFI error.
#[no_mangle]
pub extern "C" fn mk_loft_prepare_rows(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_domain(run_loft_prepare_rows(unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

// ---- 3. Drawing 2D Even-Odd Fill ----------------------------------------------------------

fn run_drawing_even_odd_fill(
    segments: &[[f64; 4]],
    work_limit: u32,
) -> (i32, Vec<u8>) {
    let limit = if work_limit == 0 {
        FILL_WORK_LIMIT
    } else {
        work_limit as usize
    };
    match even_odd_fill(segments, limit) {
        Ok(verts) => {
            let mut w = BinWriter::with_capacity(verts.len() * 16);
            for p in verts {
                w.push_f64(p[0]);
                w.push_f64(p[1]);
            }
            (0, w.finish())
        }
        Err(e) => (1, encode_drawing_error_json(&e)),
    }
}

/// Even-odd slab-decomposition triangulation of unordered 2D segments `[ax, ay, bx, by]`.
///
/// Input: `seg_ptr` points to `[f64; seg_count * 4]`. `work_limit == 0` uses `FILL_WORK_LIMIT`.
/// Output (`rt.last_blob`): status `0` -> flat `[f64; vert_count * 2]`; status `1` -> JSON error.
#[no_mangle]
pub extern "C" fn mk_drawing_even_odd_fill(seg_ptr: u32, seg_count: u32, work_limit: u32) -> i32 {
    finish_domain(
        read_segments_unaligned(seg_ptr, seg_count)
            .map(|segs| run_drawing_even_odd_fill(&segs, work_limit)),
    )
}

// ---- 4. Drawing 2D Even-Odd Hatch ---------------------------------------------------------

fn run_drawing_even_odd_hatch(
    segments: &[[f64; 4]],
    spacing: f64,
    angle_deg: f64,
) -> (i32, Vec<u8>) {
    match even_odd_hatch(segments, spacing, angle_deg) {
        Ok(out_segs) => {
            let mut w = BinWriter::with_capacity(out_segs.len() * 32);
            for seg in out_segs {
                w.push_f64(seg[0]);
                w.push_f64(seg[1]);
                w.push_f64(seg[2]);
                w.push_f64(seg[3]);
            }
            (0, w.finish())
        }
        Err(e) => (1, encode_drawing_error_json(&e)),
    }
}

/// Even-odd interior hatch lines spaced by `spacing` at `angle_deg` degrees.
///
/// Input: `seg_ptr` points to `[f64; seg_count * 4]`.
/// Output (`rt.last_blob`): status `0` -> flat `[f64; out_seg_count * 4]`; status `1` -> JSON error.
#[no_mangle]
pub extern "C" fn mk_drawing_even_odd_hatch(
    seg_ptr: u32,
    seg_count: u32,
    spacing: f64,
    angle_deg: f64,
) -> i32 {
    finish_domain(
        read_segments_unaligned(seg_ptr, seg_count)
            .map(|segs| run_drawing_even_odd_hatch(&segs, spacing, angle_deg)),
    )
}

// ---- 5. Drawing 2D Segment Chaining -------------------------------------------------------

fn run_drawing_chain_segments(segments: &[[f64; 4]], tol: f64) -> Result<Vec<u8>, KernelError> {
    if !tol.is_finite() || tol <= 0.0 {
        return Err(KernelError::invalid_value(
            "tol",
            "chain tolerance must be finite and > 0",
        ));
    }
    let polylines = chain_segments(segments, tol);
    let total_pts: usize = polylines.iter().map(Vec::len).sum();
    let mut w = BinWriter::with_capacity(4 + polylines.len() * 4 + total_pts * 16);
    w.push_u32(polylines.len() as u32);
    for poly in &polylines {
        w.push_u32(poly.len() as u32);
    }
    for poly in &polylines {
        for &p in poly {
            w.push_f64(p[0]);
            w.push_f64(p[1]);
        }
    }
    Ok(w.finish())
}

/// Stitch unordered 2D segments into polylines by shared endpoints within `tol`.
///
/// Input: `seg_ptr` points to `[f64; seg_count * 4]`.
/// Output (`rt.last_blob`): `[poly_count: u32][len_0: u32, ..., len_{k-1}: u32][f64 xy coords...]`.
#[no_mangle]
pub extern "C" fn mk_drawing_chain_segments(seg_ptr: u32, seg_count: u32, tol: f64) -> i32 {
    finish_binary(
        read_segments_unaligned(seg_ptr, seg_count)
            .and_then(|segs| run_drawing_chain_segments(&segs, tol)),
    )
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_modeling_kernel::dmath::{cos, sin};
    use forgeax_modeling_kernel::mesh::geom::{add, cross, normalize, scale};
    use std::f64::consts::PI;

    fn encode_sweep_payload(
        rows: &[Vec<Vec3>],
        closed: bool,
        tol: f64,
        max_hits: u32,
        arc: Option<(f64, f64, &[f64])>,
    ) -> Vec<u8> {
        let mut flags = if closed { FLAG_SWEEP_CLOSED } else { 0 };
        if arc.is_some() {
            flags |= FLAG_SWEEP_HAS_ARC;
        }
        let ring_len = rows.first().map_or(0, Vec::len);
        let mut w = BinWriter::with_capacity(24 + rows.len() * ring_len * 24 + 64);
        w.push_u32(rows.len() as u32);
        w.push_u32(ring_len as u32);
        w.push_u32(flags);
        w.push_u32(max_hits);
        w.push_f64(tol);
        for row in rows {
            for &p in row {
                w.push_vec3(p);
            }
        }
        if let Some((total, radius, s_vals)) = arc {
            w.push_f64(total);
            w.push_f64(radius);
            for &s in s_vals {
                w.push_f64(s);
            }
        }
        w.finish()
    }

    fn helix_rows(pitch: f64, tube_r: f64) -> Vec<Vec<Vec3>> {
        let stations = 40usize;
        let sides = 8usize;
        let mut rows = Vec::with_capacity(stations);
        for i in 0..stations {
            let t = (i as f64) / ((stations - 1) as f64);
            let th = t * 2.0 * 2.0 * PI;
            let c = [cos(th), pitch * t * 2.0, sin(th)];
            let radial = [cos(th), 0.0, sin(th)];
            let tan = normalize([-sin(th) * 2.0 * PI, pitch, cos(th) * 2.0 * PI]);
            let bin = normalize(cross(tan, radial));
            let ring = (0..sides)
                .map(|j| {
                    let ph = (j as f64) * 2.0 * PI / (sides as f64);
                    add(c, add(scale(radial, tube_r * cos(ph)), scale(bin, tube_r * sin(ph))))
                })
                .collect();
            rows.push(ring);
        }
        rows
    }

    #[test]
    fn sweep_overlap_wasm_codec_detects_crossing_vs_clean() {
        let clean = helix_rows(1.0, 0.2);
        let pkt_clean = encode_sweep_payload(&clean, false, 1e-6, 0, None);
        let out_clean = run_sweep_overlap_check(&pkt_clean).unwrap();
        assert_eq!(std::str::from_utf8(&out_clean).unwrap(), "null");

        let bad = helix_rows(0.25, 0.3);
        let pkt_bad = encode_sweep_payload(&bad, false, 1e-6, 4, None);
        let out_bad = run_sweep_overlap_check(&pkt_bad).unwrap();
        let json = std::str::from_utf8(&out_bad).unwrap();
        assert!(json.contains("\"spanA\":"));
        assert!(json.contains("\"spanB\":"));
        assert!(json.contains("\"point\":["));
        assert!(json.contains("\"spans\":["));
        assert!(json.contains("\"at\":["));

        // Malformed payload rejected cleanly
        assert!(run_sweep_overlap_check(&[0u8; 8]).is_err());
    }

    #[test]
    fn loft_prepare_rows_wasm_codec_roundtrip_and_domain_error() {
        let p0 = vec![
            [-1.0, -1.0, 0.0],
            [1.0, -1.0, 0.0],
            [1.0, 1.0, 0.0],
            [-1.0, 1.0, 0.0],
        ];
        let p1 = vec![[0.0, -1.0, 2.0], [1.0, 1.0, 2.0], [-1.0, 1.0, 2.0]];

        let encode_loft = |profiles: &[Vec<Vec3>], flags: u32, segs: u32| -> Vec<u8> {
            let mut w = BinWriter::with_capacity(256);
            w.push_u32(profiles.len() as u32);
            w.push_u32(flags);
            w.push_u32(segs);
            w.push_u32(0);
            w.push_f64(40.0);
            w.push_f64(1e-6);
            for p in profiles {
                w.push_u32(p.len() as u32);
            }
            for p in profiles {
                for &v in p {
                    w.push_vec3(v);
                }
            }
            w.finish()
        };

        let pkt = encode_loft(&[p0.clone(), p1.clone()], FLAG_LOFT_CAPS, 2);
        let (status, blob) = run_loft_prepare_rows(&pkt).unwrap();
        assert_eq!(status, 0);
        let mut r = BinReader::new(&blob);
        let row_count = r.u32().unwrap();
        let ring_len = r.u32().unwrap();
        let span_count = r.u32().unwrap();
        let u_len = r.u32().unwrap();
        let v_len = r.u32().unwrap();
        let section_count = r.u32().unwrap();
        assert_eq!(row_count, 3);
        assert!(ring_len >= 5);
        assert_eq!(span_count, 2);
        assert_eq!(u_len, ring_len + 1);
        assert_eq!(v_len, row_count);
        assert_eq!(section_count, 2);

        // Index mode with mismatched vertex counts returns domain error status 1
        let pkt_bad = encode_loft(&[p0, p1], FLAG_LOFT_MATCH_INDEX | FLAG_LOFT_CAPS, 1);
        let (bad_status, err_blob) = run_loft_prepare_rows(&pkt_bad).unwrap();
        assert_eq!(bad_status, 1);
        let err_json = std::str::from_utf8(&err_blob).unwrap();
        assert!(err_json.contains("\"code\":\"model-invalid-argument\""));
    }

    #[test]
    fn drawing_fill_hatch_and_chain_wasm_roundtrips() {
        let mut ring = vec![
            [-4.0, -4.0, 4.0, -4.0],
            [4.0, -4.0, 4.0, 4.0],
            [4.0, 4.0, -4.0, 4.0],
            [-4.0, 4.0, -4.0, -4.0],
            [-2.0, -2.0, 2.0, -2.0],
            [2.0, -2.0, 2.0, 2.0],
            [2.0, 2.0, -2.0, 2.0],
            [-2.0, 2.0, -2.0, -2.0],
        ];

        // Even-odd fill: area 64 - 16 = 48
        let (fill_status, fill_blob) = run_drawing_even_odd_fill(&ring, 0);
        assert_eq!(fill_status, 0);
        assert_eq!(fill_blob.len() % 48, 0); // 3 vertices * 2 f64 * 8 bytes = 48 bytes per triangle
        let mut r = BinReader::new(&fill_blob);
        let vert_count = fill_blob.len() / 16;
        let mut verts = Vec::with_capacity(vert_count);
        for _ in 0..vert_count {
            verts.push([r.f64().unwrap(), r.f64().unwrap()]);
        }
        let mut area = 0.0;
        for tri in verts.chunks_exact(3) {
            area += 0.5
                * ((tri[1][0] - tri[0][0]) * (tri[2][1] - tri[0][1])
                    - (tri[1][1] - tri[0][1]) * (tri[2][0] - tri[0][0]));
        }
        assert!((area - 48.0).abs() < 1e-9);

        // Work limit rejection returns status 1 + JSON error
        let (over_status, over_blob) = run_drawing_even_odd_fill(&ring, 1);
        assert_eq!(over_status, 1);
        assert!(std::str::from_utf8(&over_blob)
            .unwrap()
            .contains("\"code\":\"model-work-budget\""));

        // Even-odd hatch at 45 degrees
        let (hatch_status, hatch_blob) = run_drawing_even_odd_hatch(&ring, 1.0, 45.0);
        assert_eq!(hatch_status, 0);
        assert!(!hatch_blob.is_empty());
        assert_eq!(hatch_blob.len() % 32, 0);

        // Chain segments stitches shuffled ring into 2 closed loops of 5 points each
        ring.swap(1, 3);
        let chain_blob = run_drawing_chain_segments(&ring, 1e-5).unwrap();
        let mut cr = BinReader::new(&chain_blob);
        let poly_count = cr.u32().unwrap();
        assert_eq!(poly_count, 2);
        let l0 = cr.u32().unwrap();
        let l1 = cr.u32().unwrap();
        assert_eq!(l0, 5);
        assert_eq!(l1, 5);
        assert_eq!(cr.remaining(), ((l0 + l1) as usize) * 16);

        // Invalid chain tolerance fails cleanly
        assert!(run_drawing_chain_segments(&ring, 0.0).is_err());
    }
}
