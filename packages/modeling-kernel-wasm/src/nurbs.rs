//! Zero-copy C-ABI WASM exports for shared geometric NURBS curves, surfaces,
//! evaluation, arena-managed point inversion (`SurfaceLocator`), Chapter 5 algebra,
//! interpolation/approximation/skinning/Gordon networks, variational fitting & fairing,
//! G0-G3 patch matching, normal offsetting, and single-rail / birail sweeping.
//!
//! Status convention for `-> i32` exports:
//! - `0`: succeeded (`rt.last_blob` holds the compact little-endian 8-byte-aligned binary output)
//! - `1`: domain/validation error (`rt.last_blob` holds structured `BevelError` JSON)
//! - `< 0`: kernel/FFI error (invalid handle, unknown op id, malformed binary payload)

use std::cell::RefCell;
use std::fmt::Write as _;
use std::mem::ManuallyDrop;

use forgeax_modeling_kernel::arena::{Arena, Handle};
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::nurbs::algebra::{
    compatible_curves, conform_surface, elevate_curve, frame_surface, insert_knot, normalize_curve,
    refine_curve, remove_knot, split_curve, surface_compatible, surface_elevate, surface_extend,
    surface_insert_knot, surface_normalize, surface_refine, surface_reverse, surface_split,
    transpose_surface,
};
use forgeax_modeling_kernel::nurbs::basis::{
    basis_derivatives, check_curve, check_knots, check_surface, find_span,
};
use forgeax_modeling_kernel::nurbs::construct::{
    approximate, fit_knots, interpolate, interpolate_grid, loft_surface, network_surface,
    solve_multi,
};
use forgeax_modeling_kernel::nurbs::eval::{
    curve_curvature, curve_derivatives, curve_point, normal_curvature, surface_curvature,
    surface_derivatives, surface_point, SurfaceLocator, DEFAULT_LOCATOR_SAMPLES,
};
use forgeax_modeling_kernel::nurbs::fit::{
    fair_surface, fit_surface, FairKeep, FairSurfaceOptions, Fairing, FitBoundaries, FitNet,
    FitParameters, FitSurfaceOptions,
};
use forgeax_modeling_kernel::nurbs::match_patch::{
    match_surfaces, MatchModify, MatchOptions, MatchScale,
};
use forgeax_modeling_kernel::nurbs::offset::{offset_surface, OffsetSurfaceOptions};
use forgeax_modeling_kernel::nurbs::sweep::{
    birail_surface, sweep_surface, BirailOptions, BirailScale, RailSweepOptions, SweepFrameMode,
};
use forgeax_modeling_kernel::nurbs::types::{
    ApproximateOptions, Continuity, ExtendOptions, InterpolateGridOptions, InterpolateOptions,
    LoftSurfaceOptions, NetworkOptions, NurbsCurve, NurbsSurface, Parametrization, PatchSide,
    SurfaceDirection, P3,
};
use forgeax_modeling_kernel::ops::bevel_full::BevelError;

use crate::{kernel_status, RT};

// ---- Wire Constants -----------------------------------------------------------------------

const CURVE_FLAG_HAS_WEIGHTS: u32 = 1 << 0;
const CURVE_FLAG_EXPLICIT_WEIGHTS_LEN: u32 = 1 << 1;

const SURFACE_FLAG_HAS_WEIGHTS: u32 = 1 << 0;
const SURFACE_FLAG_EXPLICIT_LENGTHS: u32 = 1 << 1;

const EVAL_MODE_CURVE_POINT: u32 = 0;
const EVAL_MODE_CURVE_DERIVATIVES: u32 = 1;
const EVAL_MODE_CURVE_CURVATURE: u32 = 2;
const EVAL_MODE_SURFACE_POINT: u32 = 3;
const EVAL_MODE_SURFACE_DERIVATIVES: u32 = 4;
const EVAL_MODE_SURFACE_CURVATURE: u32 = 5;
const EVAL_MODE_SURFACE_NORMAL_CURVATURE: u32 = 6;
const EVAL_MODE_BASIS_DERIVATIVES: u32 = 7;
const EVAL_FLAG_VALIDATE: u32 = 1 << 0;

const CURVE_OP_INSERT_KNOT: u32 = 0;
const CURVE_OP_SPLIT: u32 = 1;
const CURVE_OP_REFINE: u32 = 2;
const CURVE_OP_ELEVATE: u32 = 3;
const CURVE_OP_REMOVE_KNOT: u32 = 4;
const CURVE_OP_NORMALIZE: u32 = 5;
const CURVE_OP_COMPATIBLE: u32 = 6;

const SURFACE_OP_INSERT_KNOT: u32 = 0;
const SURFACE_OP_REFINE: u32 = 1;
const SURFACE_OP_ELEVATE: u32 = 2;
const SURFACE_OP_SPLIT: u32 = 3;
const SURFACE_OP_REVERSE: u32 = 4;
const SURFACE_OP_NORMALIZE: u32 = 5;
const SURFACE_OP_COMPATIBLE: u32 = 6;
const SURFACE_OP_TRANSPOSE: u32 = 7;
const SURFACE_OP_CONFORM: u32 = 8;
const SURFACE_OP_FRAME: u32 = 9;
const SURFACE_OP_EXTEND: u32 = 10;

const CONSTRUCT_OP_INTERPOLATE: u32 = 0;
const CONSTRUCT_OP_APPROXIMATE: u32 = 1;
const CONSTRUCT_OP_FIT_KNOTS: u32 = 2;
const CONSTRUCT_OP_LOFT_SURFACE: u32 = 3;
const CONSTRUCT_OP_INTERPOLATE_GRID: u32 = 4;
const CONSTRUCT_OP_NETWORK_SURFACE: u32 = 5;
const CONSTRUCT_OP_SOLVE_DENSE: u32 = 6;

const FIT_FLAG_HAS_DEGREE: u32 = 1 << 0;
const FIT_FLAG_NET_AUTO: u32 = 1 << 1;
const FIT_FLAG_HAS_MAX_ERROR: u32 = 1 << 2;
const FIT_FLAG_HAS_MAX_NET: u32 = 1 << 3;
const FIT_FLAG_HAS_FAIR: u32 = 1 << 4;
const FIT_FLAG_HAS_PARAM_KIND: u32 = 1 << 5;
const FIT_FLAG_HAS_PARAMETERS: u32 = 1 << 6;
const FIT_FLAG_HAS_BOUNDARY_U0: u32 = 1 << 7;
const FIT_FLAG_HAS_BOUNDARY_U1: u32 = 1 << 8;
const FIT_FLAG_HAS_BOUNDARY_V0: u32 = 1 << 9;
const FIT_FLAG_HAS_BOUNDARY_V1: u32 = 1 << 10;
const FIT_FLAG_RAGGED_GRID: u32 = 1 << 11;

const OFFSET_FLAG_HAS_TOLERANCE: u32 = 1 << 0;
const OFFSET_FLAG_HAS_MAX_NET: u32 = 1 << 1;

const SWEEP_FLAG_HAS_PARAMETERS: u32 = 1 << 0;
const SWEEP_FLAG_FRAME_UP: u32 = 1 << 1;
const SWEEP_FLAG_HAS_TOLERANCE: u32 = 1 << 2;
const SWEEP_FLAG_HAS_MAX_STATIONS: u32 = 1 << 3;
const SWEEP_FLAG_HAS_DEGREE: u32 = 1 << 4;

const BIRAIL_FLAG_HAS_PARAMETERS: u32 = 1 << 0;
const BIRAIL_FLAG_HAS_TOLERANCE: u32 = 1 << 1;
const BIRAIL_FLAG_HAS_MAX_STATIONS: u32 = 1 << 2;
const BIRAIL_FLAG_HAS_DEGREE: u32 = 1 << 3;

const NONE_U32: u32 = 0xffff_ffff;

// ---- Arena-Managed SurfaceLocator ---------------------------------------------------------

/// Self-owning wrapper holding a heap-pinned `NurbsSurface` and a prebuilt `SurfaceLocator`
/// whose grid is computed once on creation and reused across all `locate` calls.
struct OwnedSurfaceLocator {
    locator: ManuallyDrop<SurfaceLocator<'static>>,
    surface_ptr: *mut NurbsSurface,
}

impl OwnedSurfaceLocator {
    fn new(surface: NurbsSurface, samples: usize) -> Self {
        let surface_ptr = Box::into_raw(Box::new(surface));
        // SAFETY: `surface_ptr` is heap-allocated, never moved, never mutated, and only
        // freed in `Drop::drop` strictly after `self.locator` is dropped.
        let surface_ref: &'static NurbsSurface = unsafe { &*surface_ptr };
        let locator = ManuallyDrop::new(SurfaceLocator::new(surface_ref, samples));
        Self {
            locator,
            surface_ptr,
        }
    }
}

impl Drop for OwnedSurfaceLocator {
    fn drop(&mut self) {
        // SAFETY: `locator` is dropped first while `surface_ptr` is still valid, then the
        // heap allocation is reclaimed exactly once.
        unsafe {
            ManuallyDrop::drop(&mut self.locator);
            drop(Box::from_raw(self.surface_ptr));
        }
    }
}

thread_local! {
    static SURFACE_LOCATORS: RefCell<Arena<OwnedSurfaceLocator>> = RefCell::new(Arena::new());
}

// ---- Memory, Error & Binary Codec Helpers -------------------------------------------------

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

    fn u32_vec(&mut self, count: usize) -> Option<Vec<u32>> {
        let byte_len = count.checked_mul(4)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(4) {
            out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Some(out)
    }

    fn f64_vec(&mut self, count: usize) -> Option<Vec<f64>> {
        let byte_len = count.checked_mul(8)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(8) {
            out.push(f64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]));
        }
        Some(out)
    }

    fn p3_vec(&mut self, count: usize) -> Option<Vec<P3>> {
        let byte_len = count.checked_mul(24)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(24) {
            let x = f64::from_le_bytes(chunk[0..8].try_into().ok()?);
            let y = f64::from_le_bytes(chunk[8..16].try_into().ok()?);
            let z = f64::from_le_bytes(chunk[16..24].try_into().ok()?);
            out.push([x, y, z]);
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

    fn push_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_p3(&mut self, p: P3) {
        self.push_f64(p[0]);
        self.push_f64(p[1]);
        self.push_f64(p[2]);
    }

    fn push_f64_slice(&mut self, s: &[f64]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

// ---- Shared Compact Binary Curve / Surface Codec ------------------------------------------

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

fn encode_curve(curve: &NurbsCurve) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(curve_encoded_bytes(curve));
    write_curve(&mut w, curve);
    w.finish()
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

fn encode_surface(s: &NurbsSurface) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(surface_encoded_bytes(s));
    write_surface(&mut w, s);
    w.finish()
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

fn decode_parametrization(v: u32) -> Result<Parametrization, KernelError> {
    match v {
        0 => Ok(Parametrization::Uniform),
        1 => Ok(Parametrization::Chord),
        2 => Ok(Parametrization::Centripetal),
        _ => Err(KernelError::invalid_value(
            "parametrization",
            "expected 0 (uniform), 1 (chord), or 2 (centripetal)",
        )),
    }
}

fn decode_point_grid(
    r: &mut BinReader<'_>,
    n_rows: usize,
    n_cols: usize,
    ragged: bool,
) -> Option<Vec<Vec<P3>>> {
    if ragged {
        let lens = r.u32_vec(n_rows)?;
        r.align8()?;
        let mut rows = Vec::with_capacity(n_rows);
        for len in lens {
            rows.push(r.p3_vec(len as usize)?);
        }
        Some(rows)
    } else {
        let mut rows = Vec::with_capacity(n_rows);
        for _ in 0..n_rows {
            rows.push(r.p3_vec(n_cols)?);
        }
        Some(rows)
    }
}

/// Fast structural guard preventing panics on unvalidated eval inputs.
fn curve_eval_safe(c: &NurbsCurve) -> Result<(), KernelError> {
    let n = c.points.len();
    if c.degree < 1
        || n < c.degree + 1
        || c.knots.len() != n + c.degree + 1
        || c.weights.as_ref().is_some_and(|ws| ws.len() != n)
    {
        return Err(KernelError::invalid_value(
            "curve",
            "curve dimensions do not satisfy degree/knot/weight bounds",
        ));
    }
    Ok(())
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

// ---- Core Dispatch Runners ----------------------------------------------------------------

fn run_eval_batch(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let mode = r.u32().ok_or_else(|| malformed("payload"))?;
    let order = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let validate = (flags & EVAL_FLAG_VALIDATE) != 0;

    match mode {
        EVAL_MODE_CURVE_POINT | EVAL_MODE_CURVE_DERIVATIVES | EVAL_MODE_CURVE_CURVATURE => {
            let curve = decode_curve(&mut r).ok_or_else(|| malformed("curve"))?;
            let params = r.f64_vec(count).ok_or_else(|| malformed("params"))?;
            if validate {
                if let Err(be) = check_curve(&curve) {
                    return Ok((1, serialize_bevel_err(&be)));
                }
            } else {
                curve_eval_safe(&curve)?;
            }
            match mode {
                EVAL_MODE_CURVE_POINT => {
                    let mut w = BinWriter::with_capacity(count * 24);
                    for t in params {
                        w.push_p3(curve_point(&curve, t));
                    }
                    Ok((0, w.finish()))
                }
                EVAL_MODE_CURVE_DERIVATIVES => {
                    let stride = (order + 1)
                        .checked_mul(24)
                        .ok_or_else(|| malformed("order"))?;
                    let cap = count.checked_mul(stride).ok_or_else(|| malformed("count"))?;
                    let mut w = BinWriter::with_capacity(cap);
                    for t in params {
                        let ders = curve_derivatives(&curve, t, order);
                        for d in ders {
                            w.push_p3(d);
                        }
                    }
                    Ok((0, w.finish()))
                }
                _ => {
                    let mut w = BinWriter::with_capacity(count * 14 * 8);
                    for t in params {
                        let cc = curve_curvature(&curve, t);
                        w.push_p3(cc.point);
                        w.push_p3(cc.tangent);
                        w.push_f64(cc.speed);
                        w.push_f64(cc.curvature);
                        w.push_p3(cc.binormal);
                        w.push_p3(cc.normal);
                    }
                    Ok((0, w.finish()))
                }
            }
        }
        EVAL_MODE_SURFACE_POINT | EVAL_MODE_SURFACE_DERIVATIVES | EVAL_MODE_SURFACE_CURVATURE => {
            let surface = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            let uv_len = count.checked_mul(2).ok_or_else(|| malformed("count"))?;
            let uvs = r.f64_vec(uv_len).ok_or_else(|| malformed("uvs"))?;
            if validate {
                if let Err(be) = check_surface(&surface) {
                    return Ok((1, serialize_bevel_err(&be)));
                }
            } else {
                surface_eval_safe(&surface)?;
            }
            match mode {
                EVAL_MODE_SURFACE_POINT => {
                    let mut w = BinWriter::with_capacity(count * 24);
                    for i in 0..count {
                        w.push_p3(surface_point(&surface, uvs[2 * i], uvs[2 * i + 1]));
                    }
                    Ok((0, w.finish()))
                }
                EVAL_MODE_SURFACE_DERIVATIVES => {
                    let entries = (order + 1)
                        .checked_mul(order + 2)
                        .ok_or_else(|| malformed("order"))?
                        / 2;
                    let cap = count
                        .checked_mul(entries)
                        .and_then(|v| v.checked_mul(24))
                        .ok_or_else(|| malformed("count"))?;
                    let mut w = BinWriter::with_capacity(cap);
                    for i in 0..count {
                        let skl = surface_derivatives(&surface, uvs[2 * i], uvs[2 * i + 1], order);
                        for row in skl {
                            for p in row {
                                w.push_p3(p);
                            }
                        }
                    }
                    Ok((0, w.finish()))
                }
                _ => {
                    let mut w = BinWriter::with_capacity(count * 23 * 8);
                    for i in 0..count {
                        if let Some(sc) = surface_curvature(&surface, uvs[2 * i], uvs[2 * i + 1]) {
                            w.push_f64(1.0);
                            w.push_p3(sc.point);
                            w.push_p3(sc.su);
                            w.push_p3(sc.sv);
                            w.push_p3(sc.normal);
                            w.push_f64_slice(&sc.first);
                            w.push_f64_slice(&sc.second);
                            w.push_f64(sc.gaussian);
                            w.push_f64(sc.mean);
                            w.push_f64(sc.k1);
                            w.push_f64(sc.k2);
                        } else {
                            for _ in 0..23 {
                                w.push_f64(0.0);
                            }
                        }
                    }
                    Ok((0, w.finish()))
                }
            }
        }
        EVAL_MODE_SURFACE_NORMAL_CURVATURE => {
            let surface = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            let q_len = count.checked_mul(5).ok_or_else(|| malformed("count"))?;
            let queries = r.f64_vec(q_len).ok_or_else(|| malformed("queries"))?;
            if validate {
                if let Err(be) = check_surface(&surface) {
                    return Ok((1, serialize_bevel_err(&be)));
                }
            } else {
                surface_eval_safe(&surface)?;
            }
            let mut w = BinWriter::with_capacity(count * 16);
            for i in 0..count {
                let b = 5 * i;
                if let Some(sc) = surface_curvature(&surface, queries[b], queries[b + 1]) {
                    let kn = normal_curvature(&sc, [queries[b + 2], queries[b + 3], queries[b + 4]]);
                    w.push_f64(1.0);
                    w.push_f64(kn);
                } else {
                    w.push_f64(0.0);
                    w.push_f64(0.0);
                }
            }
            Ok((0, w.finish()))
        }
        EVAL_MODE_BASIS_DERIVATIVES => {
            let n_ctrl = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let degree = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_knots = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let knots = r.f64_vec(n_knots).ok_or_else(|| malformed("knots"))?;
            let params = r.f64_vec(count).ok_or_else(|| malformed("params"))?;
            if validate {
                if let Err(be) = check_knots("basis", &knots, n_ctrl, degree) {
                    return Ok((1, serialize_bevel_err(&be)));
                }
            } else if degree < 1 || n_ctrl < degree + 1 || knots.len() != n_ctrl + degree + 1 {
                return Err(KernelError::invalid_value(
                    "knots",
                    "knot vector dimensions do not match control count and degree",
                ));
            }
            let per = 1usize
                .checked_add(
                    (order + 1)
                        .checked_mul(degree + 1)
                        .ok_or_else(|| malformed("order"))?,
                )
                .ok_or_else(|| malformed("order"))?;
            let cap = count
                .checked_mul(per)
                .and_then(|v| v.checked_mul(8))
                .ok_or_else(|| malformed("count"))?;
            let mut w = BinWriter::with_capacity(cap);
            for u in params {
                let span = find_span(n_ctrl, degree, u, &knots);
                let ders = basis_derivatives(span, u, degree, order, &knots);
                w.push_f64(span as f64);
                for row in ders {
                    w.push_f64_slice(&row);
                }
            }
            Ok((0, w.finish()))
        }
        _ => Err(KernelError::invalid_value("mode", "unknown NURBS eval mode")),
    }
}

fn run_curve_op(op_id: u32, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    match op_id {
        CURVE_OP_INSERT_KNOT => {
            let times = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let t = r.f64().ok_or_else(|| malformed("payload"))?;
            let curve = decode_curve(&mut r).ok_or_else(|| malformed("curve"))?;
            if let Err(be) = check_curve(&curve) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            let out = insert_knot(&curve, t, times);
            Ok((0, encode_curve(&out)))
        }
        CURVE_OP_SPLIT => {
            let t = r.f64().ok_or_else(|| malformed("payload"))?;
            let curve = decode_curve(&mut r).ok_or_else(|| malformed("curve"))?;
            match split_curve(&curve, t) {
                Ok((before, after)) => {
                    let mut w = BinWriter::with_capacity(
                        curve_encoded_bytes(&before) + curve_encoded_bytes(&after),
                    );
                    write_curve(&mut w, &before);
                    write_curve(&mut w, &after);
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        CURVE_OP_REFINE => {
            let knot_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let knots = r.f64_vec(knot_count).ok_or_else(|| malformed("knots"))?;
            let curve = decode_curve(&mut r).ok_or_else(|| malformed("curve"))?;
            if let Err(be) = check_curve(&curve) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            let out = refine_curve(&curve, &knots);
            Ok((0, encode_curve(&out)))
        }
        CURVE_OP_ELEVATE => {
            let by = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let curve = decode_curve(&mut r).ok_or_else(|| malformed("curve"))?;
            if let Err(be) = check_curve(&curve) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            let out = elevate_curve(&curve, by);
            Ok((0, encode_curve(&out)))
        }
        CURVE_OP_REMOVE_KNOT => {
            let u = r.f64().ok_or_else(|| malformed("payload"))?;
            let tol = r.f64().ok_or_else(|| malformed("payload"))?;
            let curve = decode_curve(&mut r).ok_or_else(|| malformed("curve"))?;
            if let Err(be) = check_curve(&curve) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            match remove_knot(&curve, u, tol) {
                Some(out) => {
                    let mut w = BinWriter::with_capacity(8 + curve_encoded_bytes(&out));
                    w.push_u32(1);
                    w.push_u32(0);
                    write_curve(&mut w, &out);
                    Ok((0, w.finish()))
                }
                None => {
                    let mut w = BinWriter::with_capacity(8);
                    w.push_u32(0);
                    w.push_u32(0);
                    Ok((0, w.finish()))
                }
            }
        }
        CURVE_OP_NORMALIZE => {
            let curve = decode_curve(&mut r).ok_or_else(|| malformed("curve"))?;
            if let Err(be) = check_curve(&curve) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            let out = normalize_curve(&curve);
            Ok((0, encode_curve(&out)))
        }
        CURVE_OP_COMPATIBLE => {
            let count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let mut curves = Vec::with_capacity(count);
            for _ in 0..count {
                let c = decode_curve(&mut r).ok_or_else(|| malformed("curves"))?;
                if let Err(be) = check_curve(&c) {
                    return Ok((1, serialize_bevel_err(&be)));
                }
                curves.push(c);
            }
            let out = compatible_curves(&curves);
            let total_bytes: usize = 8 + out.iter().map(curve_encoded_bytes).sum::<usize>();
            let mut w = BinWriter::with_capacity(total_bytes);
            w.push_u32(out.len() as u32);
            w.push_u32(0);
            for c in &out {
                write_curve(&mut w, c);
            }
            Ok((0, w.finish()))
        }
        _ => Err(KernelError::invalid_value("opId", "unknown NURBS curve op")),
    }
}

fn run_surface_op(op_id: u32, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    match op_id {
        SURFACE_OP_INSERT_KNOT => {
            let dir = decode_dir(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let times = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let t = r.f64().ok_or_else(|| malformed("payload"))?;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            match surface_insert_knot(&s, dir, t, times) {
                Ok(out) => Ok((0, encode_surface(&out))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        SURFACE_OP_REFINE => {
            let dir = decode_dir(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let knot_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let knots = r.f64_vec(knot_count).ok_or_else(|| malformed("knots"))?;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            match surface_refine(&s, dir, &knots) {
                Ok(out) => Ok((0, encode_surface(&out))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        SURFACE_OP_ELEVATE => {
            let dir = decode_dir(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let by = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            match surface_elevate(&s, dir, by) {
                Ok(out) => Ok((0, encode_surface(&out))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        SURFACE_OP_SPLIT => {
            let dir = decode_dir(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let t = r.f64().ok_or_else(|| malformed("payload"))?;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            match surface_split(&s, dir, t) {
                Ok((before, after)) => {
                    let mut w = BinWriter::with_capacity(
                        surface_encoded_bytes(&before) + surface_encoded_bytes(&after),
                    );
                    write_surface(&mut w, &before);
                    write_surface(&mut w, &after);
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        SURFACE_OP_REVERSE => {
            let dir = decode_dir(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            if let Err(be) = check_surface(&s) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            Ok((0, encode_surface(&surface_reverse(&s, dir))))
        }
        SURFACE_OP_NORMALIZE => {
            let dir = decode_dir(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            if let Err(be) = check_surface(&s) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            Ok((0, encode_surface(&surface_normalize(&s, dir))))
        }
        SURFACE_OP_COMPATIBLE => {
            let dir = decode_dir(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let mut surfaces = Vec::with_capacity(count);
            for _ in 0..count {
                surfaces.push(decode_surface(&mut r).ok_or_else(|| malformed("surfaces"))?);
            }
            match surface_compatible(&surfaces, dir) {
                Ok(out) => {
                    let total_bytes: usize =
                        8 + out.iter().map(surface_encoded_bytes).sum::<usize>();
                    let mut w = BinWriter::with_capacity(total_bytes);
                    w.push_u32(out.len() as u32);
                    w.push_u32(0);
                    for surf in &out {
                        write_surface(&mut w, surf);
                    }
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        SURFACE_OP_TRANSPOSE => {
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            if let Err(be) = check_surface(&s) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            Ok((0, encode_surface(&transpose_surface(&s))))
        }
        SURFACE_OP_CONFORM => {
            let p = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let q = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let flags = r.u32().ok_or_else(|| malformed("payload"))?;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let n_uk = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_vk = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let u_knots = r.f64_vec(n_uk).ok_or_else(|| malformed("uKnots"))?;
            let v_knots = r.f64_vec(n_vk).ok_or_else(|| malformed("vKnots"))?;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            if let Err(be) = check_surface(&s) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            let uk_opt = if (flags & 1) != 0 {
                Some(u_knots.as_slice())
            } else {
                None
            };
            let vk_opt = if (flags & 2) != 0 {
                Some(v_knots.as_slice())
            } else {
                None
            };
            let out = conform_surface(&s, p, q, uk_opt, vk_opt);
            Ok((0, encode_surface(&out)))
        }
        SURFACE_OP_FRAME => {
            let side = decode_side(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let axis = decode_dir(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let inverse = r.u32().ok_or_else(|| malformed("payload"))? != 0;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            if let Err(be) = check_surface(&s) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            Ok((0, encode_surface(&frame_surface(&s, side, axis, inverse))))
        }
        SURFACE_OP_EXTEND => {
            let side = decode_side(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let continuity = decode_continuity(r.u32().ok_or_else(|| malformed("payload"))?)?;
            let length = r.f64().ok_or_else(|| malformed("payload"))?;
            let s = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
            match surface_extend(&s, side, length, ExtendOptions { continuity }) {
                Ok(out) => Ok((0, encode_surface(&out))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        _ => Err(KernelError::invalid_value("opId", "unknown NURBS surface op")),
    }
}

fn run_construct_op(op_id: u32, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    match op_id {
        CONSTRUCT_OP_INTERPOLATE => {
            let flags = r.u32().ok_or_else(|| malformed("payload"))?;
            let degree_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let param_kind_val = r.u32().ok_or_else(|| malformed("payload"))?;
            let n_pts = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_params = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let points = r.p3_vec(n_pts).ok_or_else(|| malformed("points"))?;
            let params = r.f64_vec(n_params).ok_or_else(|| malformed("parameters"))?;
            let opts = InterpolateOptions {
                degree: if (flags & 1) != 0 {
                    Some(degree_val)
                } else {
                    None
                },
                parametrization: if (flags & 2) != 0 {
                    Some(decode_parametrization(param_kind_val)?)
                } else {
                    None
                },
                parameters: if (flags & 4) != 0 {
                    Some(params)
                } else {
                    None
                },
            };
            match interpolate(&points, &opts) {
                Ok(curve) => Ok((0, encode_curve(&curve))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        CONSTRUCT_OP_APPROXIMATE => {
            let flags = r.u32().ok_or_else(|| malformed("payload"))?;
            let degree_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let param_kind_val = r.u32().ok_or_else(|| malformed("payload"))?;
            let control_points = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_pts = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_params = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad0 = r.u32().ok_or_else(|| malformed("payload"))?;
            let _pad1 = r.u32().ok_or_else(|| malformed("payload"))?;
            let points = r.p3_vec(n_pts).ok_or_else(|| malformed("points"))?;
            let params = r.f64_vec(n_params).ok_or_else(|| malformed("parameters"))?;
            let opts = ApproximateOptions {
                degree: if (flags & 1) != 0 {
                    Some(degree_val)
                } else {
                    None
                },
                parametrization: if (flags & 2) != 0 {
                    Some(decode_parametrization(param_kind_val)?)
                } else {
                    None
                },
                parameters: if (flags & 4) != 0 {
                    Some(params)
                } else {
                    None
                },
                control_points,
            };
            match approximate(&points, &opts) {
                Ok(curve) => Ok((0, encode_curve(&curve))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        CONSTRUCT_OP_FIT_KNOTS => {
            let degree = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_pts = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_params = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_knots = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let points = r.p3_vec(n_pts).ok_or_else(|| malformed("points"))?;
            let params = r.f64_vec(n_params).ok_or_else(|| malformed("params"))?;
            let knots = r.f64_vec(n_knots).ok_or_else(|| malformed("knots"))?;
            if n_pts < 2 || n_params != n_pts || degree < 1 || n_knots < 2 * (degree + 1) {
                return Err(KernelError::invalid_value(
                    "fitKnots",
                    "points, params, degree, and knots do not form a valid clamped knot vector",
                ));
            }
            let count = n_knots - degree - 1;
            if let Err(be) = check_knots("fitKnots", &knots, count, degree) {
                return Ok((1, serialize_bevel_err(&be)));
            }
            match fit_knots(&points, &params, degree, &knots) {
                Ok(curve) => Ok((0, encode_curve(&curve))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        CONSTRUCT_OP_LOFT_SURFACE => {
            let flags = r.u32().ok_or_else(|| malformed("payload"))?;
            let degree_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let param_kind_val = r.u32().ok_or_else(|| malformed("payload"))?;
            let n_curves = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_params = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let params = r.f64_vec(n_params).ok_or_else(|| malformed("parameters"))?;
            let mut curves = Vec::with_capacity(n_curves);
            for _ in 0..n_curves {
                curves.push(decode_curve(&mut r).ok_or_else(|| malformed("curves"))?);
            }
            let opts = LoftSurfaceOptions {
                degree: if (flags & 1) != 0 {
                    Some(degree_val)
                } else {
                    None
                },
                parametrization: if (flags & 2) != 0 {
                    Some(decode_parametrization(param_kind_val)?)
                } else {
                    None
                },
                parameters: if (flags & 4) != 0 {
                    Some(params)
                } else {
                    None
                },
            };
            match loft_surface(&curves, &opts) {
                Ok(surface) => Ok((0, encode_surface(&surface))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        CONSTRUCT_OP_INTERPOLATE_GRID => {
            let flags = r.u32().ok_or_else(|| malformed("payload"))?;
            let deg_u = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let deg_v = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let param_kind_val = r.u32().ok_or_else(|| malformed("payload"))?;
            let n_rows = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_cols = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let rows = decode_point_grid(&mut r, n_rows, n_cols, (flags & 8) != 0)
                .ok_or_else(|| malformed("rows"))?;
            let opts = InterpolateGridOptions {
                degree_u: if (flags & 1) != 0 { Some(deg_u) } else { None },
                degree_v: if (flags & 2) != 0 { Some(deg_v) } else { None },
                parametrization: if (flags & 4) != 0 {
                    Some(decode_parametrization(param_kind_val)?)
                } else {
                    None
                },
            };
            match interpolate_grid(&rows, &opts) {
                Ok(surface) => Ok((0, encode_surface(&surface))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        CONSTRUCT_OP_NETWORK_SURFACE => {
            let flags = r.u32().ok_or_else(|| malformed("payload"))?;
            let degree_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let samples_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_u = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let n_v = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let tol_val = r.f64().ok_or_else(|| malformed("payload"))?;
            let mut u_curves = Vec::with_capacity(n_u);
            for _ in 0..n_u {
                u_curves.push(decode_curve(&mut r).ok_or_else(|| malformed("uCurves"))?);
            }
            let mut v_curves = Vec::with_capacity(n_v);
            for _ in 0..n_v {
                v_curves.push(decode_curve(&mut r).ok_or_else(|| malformed("vCurves"))?);
            }
            let opts = NetworkOptions {
                degree: if (flags & 1) != 0 {
                    Some(degree_val)
                } else {
                    None
                },
                samples: if (flags & 2) != 0 {
                    Some(samples_val)
                } else {
                    None
                },
                tolerance: if (flags & 4) != 0 {
                    Some(tol_val)
                } else {
                    None
                },
            };
            match network_surface(&u_curves, &v_curves, &opts) {
                Ok(surface) => Ok((0, encode_surface(&surface))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        CONSTRUCT_OP_SOLVE_DENSE => {
            let n = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let m = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad0 = r.u32().ok_or_else(|| malformed("payload"))?;
            let _pad1 = r.u32().ok_or_else(|| malformed("payload"))?;
            let a_len = n.checked_mul(n).ok_or_else(|| malformed("n"))?;
            let b_len = n.checked_mul(m).ok_or_else(|| malformed("m"))?;
            let a = r.f64_vec(a_len).ok_or_else(|| malformed("A"))?;
            let b = r.f64_vec(b_len).ok_or_else(|| malformed("B"))?;
            match solve_multi(&a, &b, n, m) {
                Ok(x) => {
                    let mut w = BinWriter::with_capacity(x.len() * 8);
                    w.push_f64_slice(&x);
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        _ => Err(KernelError::invalid_value(
            "opId",
            "unknown NURBS construct op",
        )),
    }
}

fn run_fit_surface(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let deg_u = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let deg_v = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let net_u = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let net_v = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let max_net_u = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let max_net_v = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let param_kind_val = r.u32().ok_or_else(|| malformed("payload"))?;
    let n_rows = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let n_cols = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let n_pu = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let n_pv = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let _pad0 = r.u32().ok_or_else(|| malformed("payload"))?;
    let _pad1 = r.u32().ok_or_else(|| malformed("payload"))?;
    let _pad2 = r.u32().ok_or_else(|| malformed("payload"))?;
    let _pad3 = r.u32().ok_or_else(|| malformed("payload"))?;

    let max_error_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let fair_stretch = r.f64().ok_or_else(|| malformed("payload"))?;
    let fair_bend = r.f64().ok_or_else(|| malformed("payload"))?;
    let fair_rate = r.f64().ok_or_else(|| malformed("payload"))?;

    let rows = decode_point_grid(
        &mut r,
        n_rows,
        n_cols,
        (flags & FIT_FLAG_RAGGED_GRID) != 0,
    )
    .ok_or_else(|| malformed("rows"))?;

    let parameters = if (flags & FIT_FLAG_HAS_PARAMETERS) != 0 {
        let u = r.f64_vec(n_pu).ok_or_else(|| malformed("parameters.u"))?;
        let v = r.f64_vec(n_pv).ok_or_else(|| malformed("parameters.v"))?;
        Some(FitParameters { u, v })
    } else {
        None
    };

    let boundaries = FitBoundaries {
        u0: if (flags & FIT_FLAG_HAS_BOUNDARY_U0) != 0 {
            Some(decode_curve(&mut r).ok_or_else(|| malformed("boundaries.u0"))?)
        } else {
            None
        },
        u1: if (flags & FIT_FLAG_HAS_BOUNDARY_U1) != 0 {
            Some(decode_curve(&mut r).ok_or_else(|| malformed("boundaries.u1"))?)
        } else {
            None
        },
        v0: if (flags & FIT_FLAG_HAS_BOUNDARY_V0) != 0 {
            Some(decode_curve(&mut r).ok_or_else(|| malformed("boundaries.v0"))?)
        } else {
            None
        },
        v1: if (flags & FIT_FLAG_HAS_BOUNDARY_V1) != 0 {
            Some(decode_curve(&mut r).ok_or_else(|| malformed("boundaries.v1"))?)
        } else {
            None
        },
    };

    let options = FitSurfaceOptions {
        degree: if (flags & FIT_FLAG_HAS_DEGREE) != 0 {
            Some([deg_u, deg_v])
        } else {
            None
        },
        net: if (flags & FIT_FLAG_NET_AUTO) != 0 {
            FitNet::Auto
        } else {
            FitNet::Fixed([net_u, net_v])
        },
        max_error: if (flags & FIT_FLAG_HAS_MAX_ERROR) != 0 {
            Some(max_error_val)
        } else {
            None
        },
        max_net: if (flags & FIT_FLAG_HAS_MAX_NET) != 0 {
            Some([max_net_u, max_net_v])
        } else {
            None
        },
        fair: if (flags & FIT_FLAG_HAS_FAIR) != 0 {
            Some(Fairing {
                stretch: fair_stretch,
                bend: fair_bend,
                rate: fair_rate,
            })
        } else {
            None
        },
        boundaries,
        parametrization: if (flags & FIT_FLAG_HAS_PARAM_KIND) != 0 {
            Some(decode_parametrization(param_kind_val)?)
        } else {
            None
        },
        parameters,
    };

    match fit_surface(&rows, &options) {
        Ok(res) => {
            let mut w = BinWriter::with_capacity(64 + surface_encoded_bytes(&res.surface));
            w.push_u32(res.at.i as u32);
            w.push_u32(res.at.j as u32);
            w.push_u32(res.net[0] as u32);
            w.push_u32(res.net[1] as u32);
            w.push_u32(if res.converged { 1 } else { 0 });
            w.push_u32(0);
            w.push_f64(res.rms);
            w.push_f64(res.max);
            w.push_p3(res.at.point);
            write_surface(&mut w, &res.surface);
            Ok((0, w.finish()))
        }
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_fair_surface(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let keep_id = r.u32().ok_or_else(|| malformed("payload"))?;
    let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
    let stretch = r.f64().ok_or_else(|| malformed("payload"))?;
    let bend = r.f64().ok_or_else(|| malformed("payload"))?;
    let rate = r.f64().ok_or_else(|| malformed("payload"))?;
    let surface = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
    let keep = match keep_id {
        0 => FairKeep::Boundary,
        1 => FairKeep::None,
        _ => {
            return Err(KernelError::invalid_value(
                "keep",
                "expected 0 (boundary) or 1 (none)",
            ))
        }
    };
    let options = FairSurfaceOptions {
        fair: Fairing {
            stretch,
            bend,
            rate,
        },
        keep,
    };
    match fair_surface(&surface, &options) {
        Ok(out) => Ok((0, encode_surface(&out))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_match_surfaces(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let side_a = decode_side(r.u32().ok_or_else(|| malformed("payload"))?)?;
    let side_b = decode_side(r.u32().ok_or_else(|| malformed("payload"))?)?;
    let level = decode_continuity(r.u32().ok_or_else(|| malformed("payload"))?)?;
    let modify = match r.u32().ok_or_else(|| malformed("payload"))? {
        0 => MatchModify::A,
        1 => MatchModify::Both,
        _ => {
            return Err(KernelError::invalid_value(
                "modify",
                "expected 0 (a) or 1 (both)",
            ))
        }
    };
    let lock_position = r.u32().ok_or_else(|| malformed("payload"))? != 0;
    let opposite_raw = r.u32().ok_or_else(|| malformed("payload"))?;
    let opposite = if opposite_raw == NONE_U32 {
        None
    } else {
        Some(decode_continuity(opposite_raw)?)
    };
    let scale = match r.u32().ok_or_else(|| malformed("payload"))? {
        0 => MatchScale::Fit,
        1 => MatchScale::Ends,
        _ => {
            return Err(KernelError::invalid_value(
                "scale",
                "expected 0 (fit) or 1 (ends)",
            ))
        }
    };
    let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
    let influence = r.f64().ok_or_else(|| malformed("payload"))?;

    let a = decode_surface(&mut r).ok_or_else(|| malformed("a"))?;
    let b = decode_surface(&mut r).ok_or_else(|| malformed("b"))?;
    let options = MatchOptions {
        level,
        modify,
        lock_position,
        opposite,
        influence,
        scale,
    };

    match match_surfaces(&a, side_a, &b, side_b, &options) {
        Ok(res) => {
            let mut w = BinWriter::with_capacity(
                8 + surface_encoded_bytes(&res.a) + surface_encoded_bytes(&res.b),
            );
            w.push_u32(res.rows as u32);
            w.push_u32(0);
            write_surface(&mut w, &res.a);
            write_surface(&mut w, &res.b);
            Ok((0, w.finish()))
        }
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_offset_surface(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let max_net_u = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let max_net_v = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
    let distance = r.f64().ok_or_else(|| malformed("payload"))?;
    let tolerance_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let surface = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;

    let options = OffsetSurfaceOptions {
        tolerance: if (flags & OFFSET_FLAG_HAS_TOLERANCE) != 0 {
            Some(tolerance_val)
        } else {
            None
        },
        max_net: if (flags & OFFSET_FLAG_HAS_MAX_NET) != 0 {
            Some([max_net_u, max_net_v])
        } else {
            None
        },
    };

    match offset_surface(&surface, distance, &options) {
        Ok(res) => {
            let mut w = BinWriter::with_capacity(40 + surface_encoded_bytes(&res.surface));
            w.push_u32(res.net[0] as u32);
            w.push_u32(res.net[1] as u32);
            w.push_u32(if res.converged { 1 } else { 0 });
            w.push_u32(0);
            w.push_f64(res.max);
            w.push_f64(res.rms);
            w.push_f64(res.min_radius);
            write_surface(&mut w, &res.surface);
            Ok((0, w.finish()))
        }
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_sweep_surface(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let max_stations_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let degree_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let n_sections = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let n_params = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
    let tolerance_val = r.f64().ok_or_else(|| malformed("payload"))?;
    let up_x = r.f64().ok_or_else(|| malformed("payload"))?;
    let up_y = r.f64().ok_or_else(|| malformed("payload"))?;
    let up_z = r.f64().ok_or_else(|| malformed("payload"))?;
    let _pad2 = r.f64().ok_or_else(|| malformed("payload"))?;

    let params = r.f64_vec(n_params).ok_or_else(|| malformed("parameters"))?;
    let rail = decode_curve(&mut r).ok_or_else(|| malformed("rail"))?;
    let mut sections = Vec::with_capacity(n_sections);
    for _ in 0..n_sections {
        sections.push(decode_curve(&mut r).ok_or_else(|| malformed("sections"))?);
    }

    let options = RailSweepOptions {
        parameters: if (flags & SWEEP_FLAG_HAS_PARAMETERS) != 0 {
            Some(params)
        } else {
            None
        },
        frame: if (flags & SWEEP_FLAG_FRAME_UP) != 0 {
            SweepFrameMode::Up([up_x, up_y, up_z])
        } else {
            SweepFrameMode::Rmf
        },
        tolerance: if (flags & SWEEP_FLAG_HAS_TOLERANCE) != 0 {
            Some(tolerance_val)
        } else {
            None
        },
        max_stations: if (flags & SWEEP_FLAG_HAS_MAX_STATIONS) != 0 {
            Some(max_stations_val)
        } else {
            None
        },
        degree: if (flags & SWEEP_FLAG_HAS_DEGREE) != 0 {
            Some(degree_val)
        } else {
            None
        },
    };

    match sweep_surface(&rail, &sections, &options) {
        Ok(res) => {
            let mut w = BinWriter::with_capacity(16 + surface_encoded_bytes(&res.surface));
            w.push_u32(res.stations as u32);
            w.push_u32(if res.converged { 1 } else { 0 });
            w.push_f64(res.deviation);
            write_surface(&mut w, &res.surface);
            Ok((0, w.finish()))
        }
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_birail_surface(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let flags = r.u32().ok_or_else(|| malformed("payload"))?;
    let max_stations_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let degree_val = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let scale = match r.u32().ok_or_else(|| malformed("payload"))? {
        0 => BirailScale::Uniform,
        1 => BirailScale::Width,
        _ => {
            return Err(KernelError::invalid_value(
                "scale",
                "expected 0 (uniform) or 1 (width)",
            ))
        }
    };
    let n_sections = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let n_params = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let _pad0 = r.u32().ok_or_else(|| malformed("payload"))?;
    let _pad1 = r.u32().ok_or_else(|| malformed("payload"))?;
    let tolerance_val = r.f64().ok_or_else(|| malformed("payload"))?;

    let params = r.f64_vec(n_params).ok_or_else(|| malformed("parameters"))?;
    let rail_a = decode_curve(&mut r).ok_or_else(|| malformed("railA"))?;
    let rail_b = decode_curve(&mut r).ok_or_else(|| malformed("railB"))?;
    let mut sections = Vec::with_capacity(n_sections);
    for _ in 0..n_sections {
        sections.push(decode_curve(&mut r).ok_or_else(|| malformed("sections"))?);
    }

    let options = BirailOptions {
        parameters: if (flags & BIRAIL_FLAG_HAS_PARAMETERS) != 0 {
            Some(params)
        } else {
            None
        },
        tolerance: if (flags & BIRAIL_FLAG_HAS_TOLERANCE) != 0 {
            Some(tolerance_val)
        } else {
            None
        },
        max_stations: if (flags & BIRAIL_FLAG_HAS_MAX_STATIONS) != 0 {
            Some(max_stations_val)
        } else {
            None
        },
        degree: if (flags & BIRAIL_FLAG_HAS_DEGREE) != 0 {
            Some(degree_val)
        } else {
            None
        },
        scale,
    };

    match birail_surface(&rail_a, &rail_b, &sections, &options) {
        Ok(res) => {
            let mut w = BinWriter::with_capacity(32 + surface_encoded_bytes(&res.surface));
            w.push_u32(res.stations as u32);
            w.push_u32(if res.converged { 1 } else { 0 });
            w.push_f64(res.deviation);
            w.push_f64(res.rail_gap[0]);
            w.push_f64(res.rail_gap[1]);
            write_surface(&mut w, &res.surface);
            Ok((0, w.finish()))
        }
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_surface_closest(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let samples_raw = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let point_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let surface = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
    let points = r.p3_vec(point_count).ok_or_else(|| malformed("points"))?;
    if let Err(be) = check_surface(&surface) {
        return Ok((1, serialize_bevel_err(&be)));
    }
    let samples = if samples_raw == 0 {
        DEFAULT_LOCATOR_SAMPLES
    } else {
        samples_raw
    };
    let locator = SurfaceLocator::new(&surface, samples);
    let mut w = BinWriter::with_capacity(point_count * 6 * 8);
    for p in points {
        let foot = locator.locate(p);
        w.push_f64(foot.u);
        w.push_f64(foot.v);
        w.push_p3(foot.point);
        w.push_f64(foot.distance);
    }
    Ok((0, w.finish()))
}

// ---- 1. Validation & Eval C-ABI Exports ---------------------------------------------------

/// Validate a compact binary NURBS curve packet.
/// Returns `0` when valid, `1` with `BevelError` JSON in `rt.last_blob`, or `-1` on malformed bytes.
#[no_mangle]
pub extern "C" fn mk_nurbs_check_curve(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let mut r = BinReader::new(raw);
        let curve = decode_curve(&mut r).ok_or_else(|| malformed("curve"))?;
        match check_curve(&curve) {
            Ok(()) => {
                rt.last_blob.clear();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                Ok(1)
            }
        }
    })
}

/// Validate a compact binary NURBS surface packet.
/// Returns `0` when valid, `1` with `BevelError` JSON in `rt.last_blob`, or `-1` on malformed bytes.
#[no_mangle]
pub extern "C" fn mk_nurbs_check_surface(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let mut r = BinReader::new(raw);
        let surface = decode_surface(&mut r).ok_or_else(|| malformed("surface"))?;
        match check_surface(&surface) {
            Ok(()) => {
                rt.last_blob.clear();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                Ok(1)
            }
        }
    })
}

/// Batch evaluate curve/surface points, rational derivatives, curvatures, normal curvatures,
/// or B-spline basis functions and derivatives. Writes raw little-endian `f64` output to `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_nurbs_eval_batch(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_eval_batch(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

// ---- 2. Arena-Managed SurfaceLocator & Closest Point C-ABI Exports ------------------------

/// Build and retain an arena-managed `SurfaceLocator` with a `(samples + 1) x (samples + 1)`
/// pre-sampled start grid (`samples == 0` uses default `24` -> `25 x 25` grid).
/// Returns a non-zero handle on success, or `0` on failure (domain error JSON in `rt.last_blob`
/// if `mk_last_blob_len() > 0`, otherwise inspect `mk_last_error_*`).
#[no_mangle]
pub extern "C" fn mk_nurbs_locator_create(
    payload_ptr: u32,
    payload_len: u32,
    samples: u32,
) -> u64 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        rt.last_blob.clear();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let mut r = BinReader::new(raw);
        let Some(surface) = decode_surface(&mut r) else {
            rt.set_error(malformed("surface"));
            return 0;
        };
        if let Err(be) = check_surface(&surface) {
            rt.last_blob = serialize_bevel_err(&be);
            rt.set_error(KernelError::invalid_value("surface", be.message));
            return 0;
        }
        let samples_eff = if samples == 0 {
            DEFAULT_LOCATOR_SAMPLES
        } else {
            samples as usize
        };
        let owned = OwnedSurfaceLocator::new(surface, samples_eff);
        SURFACE_LOCATORS.with(|arena| arena.borrow_mut().insert(owned).0)
    })
}

/// Batch locate `point_count` 3D query points (`f64[3 * point_count]` at `points_ptr`) on a
/// retained `SurfaceLocator`. Writes `[u, v, px, py, pz, dist]` (`f64 * 6`) per point to `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_nurbs_locator_locate(handle: u64, points_ptr: u32, point_count: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let count = point_count as usize;
        let byte_len = count.checked_mul(24).ok_or_else(|| malformed("pointCount"))?;
        let raw = unsafe { read_bytes(points_ptr, byte_len as u32) };
        let mut r = BinReader::new(raw);
        let points = r.p3_vec(count).ok_or_else(|| malformed("points"))?;

        let blob = SURFACE_LOCATORS.with(|arena| -> Result<Vec<u8>, KernelError> {
            let arena = arena.borrow();
            let owned = arena
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let mut w = BinWriter::with_capacity(count * 6 * 8);
            for p in points {
                let foot = owned.locator.locate(p);
                w.push_f64(foot.u);
                w.push_f64(foot.v);
                w.push_p3(foot.point);
                w.push_f64(foot.distance);
            }
            Ok(w.finish())
        })?;
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Free a retained `SurfaceLocator` handle. Returns `0` if freed, `-1` if invalid.
#[no_mangle]
pub extern "C" fn mk_nurbs_locator_free(handle: u64) -> i32 {
    SURFACE_LOCATORS.with(|arena| {
        if arena.borrow_mut().remove(Handle(handle)).is_some() {
            0
        } else {
            -1
        }
    })
}

/// One-shot closest point(s) on a NURBS surface. Writes `[u, v, px, py, pz, dist]` (`f64 * 6`) per point.
#[no_mangle]
pub extern "C" fn mk_nurbs_surface_closest(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_surface_closest(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

// ---- 3. Curve & Surface Algebra C-ABI Exports ---------------------------------------------

/// Dispatch NURBS curve algebra operations (`insert_knot`, `split_curve`, `refine_curve`,
/// `elevate_curve`, `remove_knot`, `normalize_curve`, `compatible_curves`).
#[no_mangle]
pub extern "C" fn mk_nurbs_curve_op(op_id: u32, payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_curve_op(op_id, raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

/// Dispatch NURBS surface algebra operations (`insert_knot`, `refine`, `elevate`, `split`,
/// `reverse`, `normalize`, `compatible`, `transpose`, `conform`, `frame`, `extend`).
#[no_mangle]
pub extern "C" fn mk_nurbs_surface_op(op_id: u32, payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_surface_op(op_id, raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

// ---- 4. Curve & Surface Construction C-ABI Export -----------------------------------------

/// Dispatch NURBS curve/surface construction operations (`interpolate`, `approximate`,
/// `fit_knots`, `loft_surface`, `interpolate_grid`, `network_surface`, `solve_dense`).
#[no_mangle]
pub extern "C" fn mk_nurbs_construct_op(op_id: u32, payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_construct_op(op_id, raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

// ---- 5. Fit, Fair, Match, Offset, Sweep, Birail C-ABI Exports -----------------------------

/// Least-squares NURBS surface fitting with optional variational fairing and fixed boundary curves.
#[no_mangle]
pub extern "C" fn mk_nurbs_fit_surface(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_fit_surface(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

/// Sparse Jacobi-PCG in-place surface fairing.
#[no_mangle]
pub extern "C" fn mk_nurbs_fair_surface(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_fair_surface(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

/// Boundary patch matching (`G0`..`G3` continuity across a shared edge).
#[no_mangle]
pub extern "C" fn mk_nurbs_match_surfaces(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_match_surfaces(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

/// Adaptive normal offset of a NURBS surface with focal-radius fold rejection.
#[no_mangle]
pub extern "C" fn mk_nurbs_offset_surface(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_offset_surface(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

/// Single-rail RMF or fixed-up NURBS surface sweep.
#[no_mangle]
pub extern "C" fn mk_nurbs_sweep_surface(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_sweep_surface(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

/// Two-rail (birail) NURBS surface sweep.
#[no_mangle]
pub extern "C" fn mk_nurbs_birail_surface(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let (status, blob) = run_birail_surface(raw)?;
        rt.last_blob = blob;
        Ok(status)
    })
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::FRAC_1_SQRT_2;

    fn quarter_arc(radius: f64, z: f64) -> NurbsCurve {
        NurbsCurve {
            degree: 2,
            points: vec![[radius, 0.0, z], [radius, radius, z], [0.0, radius, z]],
            weights: Some(vec![1.0, FRAC_1_SQRT_2, 1.0]),
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        }
    }

    fn line_curve(a: P3, b: P3) -> NurbsCurve {
        NurbsCurve {
            degree: 1,
            points: vec![a, b],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn plane_surface() -> NurbsSurface {
        NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [1.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn cubic_patch(x0: f64) -> NurbsSurface {
        let mut points = Vec::with_capacity(16);
        for i in 0..4 {
            for j in 0..4 {
                let u = i as f64 / 3.0;
                let v = j as f64 / 3.0;
                points.push([x0 + u, v, 0.05 * u * (1.0 - u) + 0.02 * v * v]);
            }
        }
        NurbsSurface {
            degree_u: 3,
            degree_v: 3,
            nu: 4,
            nv: 4,
            points,
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0],
        }
    }

    #[test]
    fn curve_and_surface_binary_codec_round_trip() {
        let arc = quarter_arc(2.0, 0.5);
        let bytes = encode_curve(&arc);
        assert_eq!(bytes.len() % 8, 0);
        let decoded = decode_curve(&mut BinReader::new(&bytes)).unwrap();
        assert_eq!(decoded, arc);

        let line = line_curve([0.0, 0.0, 0.0], [1.0, 2.0, 3.0]);
        let lbytes = encode_curve(&line);
        assert_eq!(lbytes.len() % 8, 0);
        assert_eq!(decode_curve(&mut BinReader::new(&lbytes)).unwrap(), line);

        let surf = cubic_patch(0.0);
        let sbytes = encode_surface(&surf);
        assert_eq!(sbytes.len() % 8, 0);
        assert_eq!(decode_surface(&mut BinReader::new(&sbytes)).unwrap(), surf);

        // Malformed weights length preserves exact count for check_curve
        let bad = NurbsCurve {
            degree: 1,
            points: vec![[0.0; 3], [1.0, 0.0, 0.0]],
            weights: Some(vec![1.0]),
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };
        let bbytes = encode_curve(&bad);
        assert_eq!(bbytes.len() % 8, 0);
        let bad_dec = decode_curve(&mut BinReader::new(&bbytes)).unwrap();
        assert_eq!(bad_dec.weights.as_ref().unwrap().len(), 1);
        let err = check_curve(&bad_dec).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"weights\":1"));
    }

    #[test]
    fn eval_batch_curves_surfaces_curvatures_and_basis() {
        let arc = quarter_arc(1.0, 0.0);
        let mut w = BinWriter::with_capacity(256);
        w.push_u32(EVAL_MODE_CURVE_CURVATURE);
        w.push_u32(2);
        w.push_u32(2);
        w.push_u32(EVAL_FLAG_VALIDATE);
        write_curve(&mut w, &arc);
        w.push_f64(0.0);
        w.push_f64(0.5);
        let (st, blob) = run_eval_batch(&w.finish()).unwrap();
        assert_eq!(st, 0);
        assert_eq!(blob.len(), 2 * 14 * 8);
        let mut r = BinReader::new(&blob);
        let vals = r.f64_vec(28).unwrap();
        // curvature at t = 0 and t = 0.5 on unit circle is 1.0
        assert!((vals[7] - 1.0).abs() < 1e-10);
        assert!((vals[14 + 7] - 1.0).abs() < 1e-10);

        // Surface curvature + normal curvature on plane
        let plane = plane_surface();
        let mut sw = BinWriter::with_capacity(256);
        sw.push_u32(EVAL_MODE_SURFACE_CURVATURE);
        sw.push_u32(2);
        sw.push_u32(1);
        sw.push_u32(EVAL_FLAG_VALIDATE);
        write_surface(&mut sw, &plane);
        sw.push_f64(0.5);
        sw.push_f64(0.5);
        let (sst, sblob) = run_eval_batch(&sw.finish()).unwrap();
        assert_eq!(sst, 0);
        let svals = BinReader::new(&sblob).f64_vec(23).unwrap();
        assert_eq!(svals[0], 1.0);
        assert!((svals[1] - 0.5).abs() < 1e-12);
        assert!((svals[2] - 0.5).abs() < 1e-12);
        assert!((svals[12] - 1.0).abs() < 1e-12); // normal.z = 1

        // Basis derivatives
        let mut bw = BinWriter::with_capacity(128);
        bw.push_u32(EVAL_MODE_BASIS_DERIVATIVES);
        bw.push_u32(1);
        bw.push_u32(1);
        bw.push_u32(EVAL_FLAG_VALIDATE);
        bw.push_u32(3); // n_ctrl
        bw.push_u32(2); // degree
        bw.push_u32(6); // n_knots
        bw.push_u32(0);
        bw.push_f64_slice(&[0.0, 0.0, 0.0, 1.0, 1.0, 1.0]);
        bw.push_f64(0.5);
        let (bst, bblob) = run_eval_batch(&bw.finish()).unwrap();
        assert_eq!(bst, 0);
        let bvals = BinReader::new(&bblob).f64_vec(1 + 2 * 3).unwrap();
        assert_eq!(bvals[0], 2.0); // span
        let sum: f64 = bvals[1..4].iter().sum();
        assert!((sum - 1.0).abs() < 1e-14);
    }

    #[test]
    fn locator_arena_lifecycle_and_one_shot_closest() {
        let surf = plane_surface();
        let owned = OwnedSurfaceLocator::new(surf.clone(), 16);
        let handle = SURFACE_LOCATORS.with(|arena| arena.borrow_mut().insert(owned).0);
        assert_ne!(handle, 0);

        let foot = SURFACE_LOCATORS.with(|arena| {
            arena
                .borrow()
                .get(Handle(handle))
                .unwrap()
                .locator
                .locate([0.25, 0.75, 0.5])
        });
        assert!((foot.u - 0.25).abs() < 1e-12);
        assert!((foot.v - 0.75).abs() < 1e-12);
        assert!((foot.distance - 0.5).abs() < 1e-12);

        assert_eq!(mk_nurbs_locator_free(handle), 0);
        assert_eq!(mk_nurbs_locator_free(handle), -1);

        // One-shot closest
        let mut w = BinWriter::with_capacity(256);
        w.push_u32(0); // default samples
        w.push_u32(2);
        write_surface(&mut w, &surf);
        w.push_p3([0.2, 0.3, 1.0]);
        w.push_p3([0.8, 0.4, -2.0]);
        let (st, blob) = run_surface_closest(&w.finish()).unwrap();
        assert_eq!(st, 0);
        let out = BinReader::new(&blob).f64_vec(12).unwrap();
        assert!((out[0] - 0.2).abs() < 1e-12);
        assert!((out[5] - 1.0).abs() < 1e-12);
        assert!((out[6] - 0.8).abs() < 1e-12);
        assert!((out[11] - 2.0).abs() < 1e-12);
    }

    #[test]
    fn curve_and_surface_algebra_ops_round_trip() {
        let arc = quarter_arc(1.0, 0.0);
        // Split curve at 0.5
        let mut w = BinWriter::with_capacity(256);
        w.push_f64(0.5);
        write_curve(&mut w, &arc);
        let (st, blob) = run_curve_op(CURVE_OP_SPLIT, &w.finish()).unwrap();
        assert_eq!(st, 0);
        let mut r = BinReader::new(&blob);
        let c0 = decode_curve(&mut r).unwrap();
        let c1 = decode_curve(&mut r).unwrap();
        let p_mid = curve_point(&arc, 0.5);
        let p0 = curve_point(&c0, 0.5);
        let p1 = curve_point(&c1, 0.5);
        assert!((p0[0] - p_mid[0]).abs() < 1e-12);
        assert!((p1[0] - p_mid[0]).abs() < 1e-12);

        // Split out of domain -> status 1 BevelError
        let mut bad = BinWriter::with_capacity(256);
        bad.push_f64(1.5);
        write_curve(&mut bad, &arc);
        let (bst, bblob) = run_curve_op(CURVE_OP_SPLIT, &bad.finish()).unwrap();
        assert_eq!(bst, 1);
        assert!(std::str::from_utf8(&bblob)
            .unwrap()
            .contains("\"model-invalid-argument\""));

        // Surface extend G1
        let plane = plane_surface();
        let mut ew = BinWriter::with_capacity(256);
        ew.push_u32(1); // U1
        ew.push_u32(1); // G1
        ew.push_f64(0.5);
        write_surface(&mut ew, &plane);
        let (est, eblob) = run_surface_op(SURFACE_OP_EXTEND, &ew.finish()).unwrap();
        assert_eq!(est, 0);
        let ext = decode_surface(&mut BinReader::new(&eblob)).unwrap();
        let end_pt = surface_point(&ext, ext.knots_u[ext.nu], 0.5);
        assert!((end_pt[0] - 1.5).abs() < 1e-6);
    }

    #[test]
    fn construct_fit_fair_match_offset_sweep_birail_packets() {
        // 1. Construct: interpolate + solve_dense
        let mut iw = BinWriter::with_capacity(256);
        iw.push_u32(1); // has_degree
        iw.push_u32(2);
        iw.push_u32(0);
        iw.push_u32(3); // 3 pts
        iw.push_u32(0);
        iw.push_u32(0);
        iw.push_p3([0.0, 0.0, 0.0]);
        iw.push_p3([1.0, 1.0, 0.0]);
        iw.push_p3([2.0, 0.0, 0.0]);
        let (ist, iblob) = run_construct_op(CONSTRUCT_OP_INTERPOLATE, &iw.finish()).unwrap();
        assert_eq!(ist, 0);
        let ic = decode_curve(&mut BinReader::new(&iblob)).unwrap();
        assert_eq!(ic.degree, 2);

        let mut sw = BinWriter::with_capacity(128);
        sw.push_u32(2);
        sw.push_u32(1);
        sw.push_u32(0);
        sw.push_u32(0);
        sw.push_f64_slice(&[2.0, 0.0, 0.0, 4.0]);
        sw.push_f64_slice(&[6.0, 12.0]);
        let (sst, sblob) = run_construct_op(CONSTRUCT_OP_SOLVE_DENSE, &sw.finish()).unwrap();
        assert_eq!(sst, 0);
        let x = BinReader::new(&sblob).f64_vec(2).unwrap();
        assert!((x[0] - 3.0).abs() < 1e-12 && (x[1] - 3.0).abs() < 1e-12);

        // 2. Fit + Fair
        let mut fw = BinWriter::with_capacity(512);
        fw.push_u32(FIT_FLAG_HAS_DEGREE | FIT_FLAG_HAS_FAIR);
        fw.push_u32(3);
        fw.push_u32(3);
        fw.push_u32(4);
        fw.push_u32(4);
        fw.push_u32(0);
        fw.push_u32(0);
        fw.push_u32(0);
        fw.push_u32(5);
        fw.push_u32(5);
        fw.push_u32(0);
        fw.push_u32(0);
        fw.push_u32(0);
        fw.push_u32(0);
        fw.push_u32(0);
        fw.push_u32(0);
        fw.push_f64(0.0);
        fw.push_f64(0.0);
        fw.push_f64(1e-4);
        fw.push_f64(0.0);
        for i in 0..5 {
            for j in 0..5 {
                let u = i as f64 / 4.0;
                let v = j as f64 / 4.0;
                fw.push_p3([u, v, 0.1 * u * v]);
            }
        }
        let (fst, fblob) = run_fit_surface(&fw.finish()).unwrap();
        assert_eq!(fst, 0);
        let mut fr = BinReader::new(&fblob);
        let _ati = fr.u32().unwrap();
        let _atj = fr.u32().unwrap();
        let net_u = fr.u32().unwrap();
        let net_v = fr.u32().unwrap();
        let conv = fr.u32().unwrap();
        let _pad = fr.u32().unwrap();
        let rms = fr.f64().unwrap();
        let max = fr.f64().unwrap();
        let _atp = fr.p3_vec(1).unwrap();
        let fitted = decode_surface(&mut fr).unwrap();
        assert_eq!((net_u, net_v, conv), (4, 4, 1));
        assert!(rms.is_finite() && max.is_finite());

        let mut fair_w = BinWriter::with_capacity(512);
        fair_w.push_u32(0); // Boundary
        fair_w.push_u32(0);
        fair_w.push_f64(0.0);
        fair_w.push_f64(1e-3);
        fair_w.push_f64(0.0);
        write_surface(&mut fair_w, &fitted);
        let (fa_st, _) = run_fair_surface(&fair_w.finish()).unwrap();
        assert_eq!(fa_st, 0);

        // 3. Match surfaces G1
        let pa = cubic_patch(1.0);
        let pb = cubic_patch(0.0);
        let mut mw = BinWriter::with_capacity(1024);
        mw.push_u32(0); // U0
        mw.push_u32(1); // U1
        mw.push_u32(1); // G1
        mw.push_u32(0); // A
        mw.push_u32(0); // lock_position = false
        mw.push_u32(0); // opposite = G0
        mw.push_u32(0); // Fit
        mw.push_u32(0);
        mw.push_f64(0.0);
        write_surface(&mut mw, &pa);
        write_surface(&mut mw, &pb);
        let (mst, mblob) = run_match_surfaces(&mw.finish()).unwrap();
        assert_eq!(mst, 0);
        let mut mr = BinReader::new(&mblob);
        assert_eq!(mr.u32().unwrap(), 2);

        // 4. Offset plane -> preserves min_radius = Infinity verbatim in f64
        let plane = plane_surface();
        let mut ow = BinWriter::with_capacity(256);
        ow.push_u32(OFFSET_FLAG_HAS_TOLERANCE);
        ow.push_u32(0);
        ow.push_u32(0);
        ow.push_u32(0);
        ow.push_f64(0.25);
        ow.push_f64(1e-9);
        write_surface(&mut ow, &plane);
        let (ost, oblob) = run_offset_surface(&ow.finish()).unwrap();
        assert_eq!(ost, 0);
        let mut or = BinReader::new(&oblob);
        let _nu = or.u32().unwrap();
        let _nv = or.u32().unwrap();
        assert_eq!(or.u32().unwrap(), 1);
        let _opad = or.u32().unwrap();
        let omax = or.f64().unwrap();
        let _orms = or.f64().unwrap();
        let min_r = or.f64().unwrap();
        assert!(omax <= 1e-9);
        assert!(min_r.is_infinite() && min_r.is_sign_positive());

        // Offset with NaN distance -> status 1 BevelError
        let mut bad_ow = BinWriter::with_capacity(256);
        bad_ow.push_u32(0);
        bad_ow.push_u32(0);
        bad_ow.push_u32(0);
        bad_ow.push_u32(0);
        bad_ow.push_f64(f64::NAN);
        bad_ow.push_f64(1e-5);
        write_surface(&mut bad_ow, &plane);
        let (bost, boblob) = run_offset_surface(&bad_ow.finish()).unwrap();
        assert_eq!(bost, 1);
        assert!(std::str::from_utf8(&boblob)
            .unwrap()
            .contains("\"model-invalid-argument\""));

        // 5. Sweep & Birail
        let rail = line_curve([0.0, 0.0, 0.0], [0.0, 0.0, 3.0]);
        let sec = quarter_arc(1.5, 0.0);
        let mut swp = BinWriter::with_capacity(512);
        swp.push_u32(SWEEP_FLAG_HAS_TOLERANCE);
        swp.push_u32(0);
        swp.push_u32(0);
        swp.push_u32(1); // 1 section
        swp.push_u32(0);
        swp.push_u32(0);
        swp.push_f64(1e-5);
        swp.push_f64(0.0);
        swp.push_f64(0.0);
        swp.push_f64(0.0);
        swp.push_f64(0.0);
        write_curve(&mut swp, &rail);
        write_curve(&mut swp, &sec);
        let (swst, swblob) = run_sweep_surface(&swp.finish()).unwrap();
        assert_eq!(swst, 0);
        let mut swr = BinReader::new(&swblob);
        assert_eq!(swr.u32().unwrap(), 4);
        assert_eq!(swr.u32().unwrap(), 1);

        let rail_a = line_curve([0.0, 0.0, 0.0], [0.0, 0.0, 2.0]);
        let rail_b = line_curve([2.0, 0.0, 0.0], [2.0, 0.0, 2.0]);
        let bsec = line_curve([0.0, 0.0, 0.0], [2.0, 0.0, 0.0]);
        let mut bw = BinWriter::with_capacity(512);
        bw.push_u32(BIRAIL_FLAG_HAS_TOLERANCE);
        bw.push_u32(0);
        bw.push_u32(0);
        bw.push_u32(0); // Uniform
        bw.push_u32(1);
        bw.push_u32(0);
        bw.push_u32(0);
        bw.push_u32(0);
        bw.push_f64(1e-5);
        write_curve(&mut bw, &rail_a);
        write_curve(&mut bw, &rail_b);
        write_curve(&mut bw, &bsec);
        let (brst, brblob) = run_birail_surface(&bw.finish()).unwrap();
        assert_eq!(brst, 0);
        let mut brr = BinReader::new(&brblob);
        assert_eq!(brr.u32().unwrap(), 4);
        assert_eq!(brr.u32().unwrap(), 1);
    }

    #[test]
    fn all_remaining_eval_modes_curve_surface_and_construct_ops() {
        let arc = quarter_arc(1.0, 0.0);
        let line = line_curve([0.0, 0.0, 0.0], [2.0, 0.0, 0.0]);
        let plane = plane_surface();

        // Curve point & derivatives eval modes
        let mut cpw = BinWriter::with_capacity(256);
        cpw.push_u32(EVAL_MODE_CURVE_POINT);
        cpw.push_u32(0);
        cpw.push_u32(1);
        cpw.push_u32(0);
        write_curve(&mut cpw, &line);
        cpw.push_f64(0.25);
        let (st, blob) = run_eval_batch(&cpw.finish()).unwrap();
        assert_eq!(st, 0);
        let p = BinReader::new(&blob).f64_vec(3).unwrap();
        assert!((p[0] - 0.5).abs() < 1e-12);

        let mut cdw = BinWriter::with_capacity(256);
        cdw.push_u32(EVAL_MODE_CURVE_DERIVATIVES);
        cdw.push_u32(1);
        cdw.push_u32(1);
        cdw.push_u32(EVAL_FLAG_VALIDATE);
        write_curve(&mut cdw, &line);
        cdw.push_f64(0.5);
        let (st, blob) = run_eval_batch(&cdw.finish()).unwrap();
        assert_eq!(st, 0);
        let d = BinReader::new(&blob).f64_vec(6).unwrap();
        assert!((d[0] - 1.0).abs() < 1e-12 && (d[3] - 2.0).abs() < 1e-12);

        // Surface point, derivatives, normal curvature
        let mut spw = BinWriter::with_capacity(256);
        spw.push_u32(EVAL_MODE_SURFACE_POINT);
        spw.push_u32(0);
        spw.push_u32(1);
        spw.push_u32(0);
        write_surface(&mut spw, &plane);
        spw.push_f64(0.3);
        spw.push_f64(0.7);
        let (st, blob) = run_eval_batch(&spw.finish()).unwrap();
        assert_eq!(st, 0);
        let sp = BinReader::new(&blob).f64_vec(3).unwrap();
        assert!((sp[0] - 0.3).abs() < 1e-12 && (sp[1] - 0.7).abs() < 1e-12);

        let mut sdw = BinWriter::with_capacity(256);
        sdw.push_u32(EVAL_MODE_SURFACE_DERIVATIVES);
        sdw.push_u32(1);
        sdw.push_u32(1);
        sdw.push_u32(0);
        write_surface(&mut sdw, &plane);
        sdw.push_f64(0.5);
        sdw.push_f64(0.5);
        let (st, blob) = run_eval_batch(&sdw.finish()).unwrap();
        assert_eq!(st, 0);
        assert_eq!(blob.len(), 3 * 3 * 8);

        let mut ncw = BinWriter::with_capacity(256);
        ncw.push_u32(EVAL_MODE_SURFACE_NORMAL_CURVATURE);
        ncw.push_u32(2);
        ncw.push_u32(1);
        ncw.push_u32(0);
        write_surface(&mut ncw, &plane);
        ncw.push_f64_slice(&[0.5, 0.5, 1.0, 0.0, 0.0]);
        let (st, blob) = run_eval_batch(&ncw.finish()).unwrap();
        assert_eq!(st, 0);
        let nc = BinReader::new(&blob).f64_vec(2).unwrap();
        assert_eq!(nc[0], 1.0);
        assert!(nc[1].abs() < 1e-12);

        // Curve ops: insert_knot -> remove_knot, refine, elevate, normalize, compatible
        let mut ik = BinWriter::with_capacity(256);
        ik.push_u32(1);
        ik.push_u32(0);
        ik.push_f64(0.5);
        write_curve(&mut ik, &arc);
        let (st, iblob) = run_curve_op(CURVE_OP_INSERT_KNOT, &ik.finish()).unwrap();
        assert_eq!(st, 0);
        let inserted = decode_curve(&mut BinReader::new(&iblob)).unwrap();
        assert_eq!(inserted.points.len(), 4);

        let mut rk = BinWriter::with_capacity(256);
        rk.push_f64(0.5);
        rk.push_f64(1e-9);
        write_curve(&mut rk, &inserted);
        let (st, rblob) = run_curve_op(CURVE_OP_REMOVE_KNOT, &rk.finish()).unwrap();
        assert_eq!(st, 0);
        let mut rr = BinReader::new(&rblob);
        assert_eq!(rr.u32().unwrap(), 1);
        let _ = rr.u32().unwrap();
        let removed = decode_curve(&mut rr).unwrap();
        assert_eq!(removed.points.len(), 3);

        let mut rf = BinWriter::with_capacity(256);
        rf.push_u32(2);
        rf.push_u32(0);
        rf.push_f64_slice(&[0.25, 0.75]);
        write_curve(&mut rf, &line);
        let (st, _) = run_curve_op(CURVE_OP_REFINE, &rf.finish()).unwrap();
        assert_eq!(st, 0);

        let mut el = BinWriter::with_capacity(256);
        el.push_u32(2);
        el.push_u32(0);
        write_curve(&mut el, &line);
        let (st, eblob) = run_curve_op(CURVE_OP_ELEVATE, &el.finish()).unwrap();
        assert_eq!(st, 0);
        assert_eq!(decode_curve(&mut BinReader::new(&eblob)).unwrap().degree, 3);

        let (st, _) = run_curve_op(CURVE_OP_NORMALIZE, &encode_curve(&arc)).unwrap();
        assert_eq!(st, 0);

        let mut cc = BinWriter::with_capacity(512);
        cc.push_u32(2);
        cc.push_u32(0);
        write_curve(&mut cc, &line);
        write_curve(&mut cc, &arc);
        let (st, cblob) = run_curve_op(CURVE_OP_COMPATIBLE, &cc.finish()).unwrap();
        assert_eq!(st, 0);
        let mut cr = BinReader::new(&cblob);
        assert_eq!(cr.u32().unwrap(), 2);

        // Surface ops: insert_knot, refine, elevate, split, reverse, normalize, compatible, transpose, conform, frame
        let mut sik = BinWriter::with_capacity(256);
        sik.push_u32(0);
        sik.push_u32(1);
        sik.push_f64(0.5);
        write_surface(&mut sik, &plane);
        let (st, _) = run_surface_op(SURFACE_OP_INSERT_KNOT, &sik.finish()).unwrap();
        assert_eq!(st, 0);

        let mut srf = BinWriter::with_capacity(256);
        srf.push_u32(1);
        srf.push_u32(1);
        srf.push_f64(0.5);
        write_surface(&mut srf, &plane);
        let (st, _) = run_surface_op(SURFACE_OP_REFINE, &srf.finish()).unwrap();
        assert_eq!(st, 0);

        let mut sel = BinWriter::with_capacity(256);
        sel.push_u32(0);
        sel.push_u32(2);
        write_surface(&mut sel, &plane);
        let (st, seblob) = run_surface_op(SURFACE_OP_ELEVATE, &sel.finish()).unwrap();
        assert_eq!(st, 0);
        assert_eq!(
            decode_surface(&mut BinReader::new(&seblob)).unwrap().degree_u,
            3
        );

        let mut ssp = BinWriter::with_capacity(256);
        ssp.push_u32(0);
        ssp.push_u32(0);
        ssp.push_f64(0.5);
        write_surface(&mut ssp, &plane);
        let (st, _) = run_surface_op(SURFACE_OP_SPLIT, &ssp.finish()).unwrap();
        assert_eq!(st, 0);

        let mut srev = BinWriter::with_capacity(256);
        srev.push_u32(1);
        srev.push_u32(0);
        write_surface(&mut srev, &plane);
        let (st, _) = run_surface_op(SURFACE_OP_REVERSE, &srev.finish()).unwrap();
        assert_eq!(st, 0);

        let mut snorm = BinWriter::with_capacity(256);
        snorm.push_u32(0);
        snorm.push_u32(0);
        write_surface(&mut snorm, &plane);
        let (st, _) = run_surface_op(SURFACE_OP_NORMALIZE, &snorm.finish()).unwrap();
        assert_eq!(st, 0);

        let mut scomp = BinWriter::with_capacity(512);
        scomp.push_u32(0);
        scomp.push_u32(2);
        write_surface(&mut scomp, &plane);
        write_surface(&mut scomp, &plane);
        let (st, _) = run_surface_op(SURFACE_OP_COMPATIBLE, &scomp.finish()).unwrap();
        assert_eq!(st, 0);

        let (st, _) = run_surface_op(SURFACE_OP_TRANSPOSE, &encode_surface(&plane)).unwrap();
        assert_eq!(st, 0);

        let mut sconf = BinWriter::with_capacity(256);
        sconf.push_u32(2);
        sconf.push_u32(2);
        sconf.push_u32(0);
        sconf.push_u32(0);
        sconf.push_u32(0);
        sconf.push_u32(0);
        write_surface(&mut sconf, &plane);
        let (st, scblob) = run_surface_op(SURFACE_OP_CONFORM, &sconf.finish()).unwrap();
        assert_eq!(st, 0);
        let sc_surf = decode_surface(&mut BinReader::new(&scblob)).unwrap();
        assert_eq!((sc_surf.degree_u, sc_surf.degree_v), (2, 2));

        let mut sfrm = BinWriter::with_capacity(256);
        sfrm.push_u32(2); // V0
        sfrm.push_u32(0); // U
        sfrm.push_u32(0); // inverse = false
        sfrm.push_u32(0);
        write_surface(&mut sfrm, &plane);
        let (st, _) = run_surface_op(SURFACE_OP_FRAME, &sfrm.finish()).unwrap();
        assert_eq!(st, 0);

        // Construct ops: approximate, fit_knots, loft, interpolate_grid, network_surface
        let mut apw = BinWriter::with_capacity(256);
        apw.push_u32(1); // has_degree
        apw.push_u32(2);
        apw.push_u32(0);
        apw.push_u32(3); // control_points
        apw.push_u32(5); // 5 pts
        apw.push_u32(0);
        apw.push_u32(0);
        apw.push_u32(0);
        for i in 0..5 {
            let x = i as f64 / 4.0;
            apw.push_p3([x, x * x, 0.0]);
        }
        let (st, _) = run_construct_op(CONSTRUCT_OP_APPROXIMATE, &apw.finish()).unwrap();
        assert_eq!(st, 0);

        let mut fkw = BinWriter::with_capacity(256);
        fkw.push_u32(2); // degree
        fkw.push_u32(4); // pts
        fkw.push_u32(4); // params
        fkw.push_u32(6); // knots (3 ctrl + 2 + 1)
        for i in 0..4 {
            let x = i as f64 / 3.0;
            fkw.push_p3([x, x * x, 0.0]);
        }
        fkw.push_f64_slice(&[0.0, 1.0 / 3.0, 2.0 / 3.0, 1.0]);
        fkw.push_f64_slice(&[0.0, 0.0, 0.0, 1.0, 1.0, 1.0]);
        let (st, _) = run_construct_op(CONSTRUCT_OP_FIT_KNOTS, &fkw.finish()).unwrap();
        assert_eq!(st, 0);

        let mut lfw = BinWriter::with_capacity(512);
        lfw.push_u32(0);
        lfw.push_u32(0);
        lfw.push_u32(0);
        lfw.push_u32(2);
        lfw.push_u32(0);
        lfw.push_u32(0);
        write_curve(&mut lfw, &line_curve([0.0, 0.0, 0.0], [1.0, 0.0, 0.0]));
        write_curve(&mut lfw, &line_curve([0.0, 1.0, 0.0], [1.0, 1.0, 0.0]));
        let (st, _) = run_construct_op(CONSTRUCT_OP_LOFT_SURFACE, &lfw.finish()).unwrap();
        assert_eq!(st, 0);

        let mut igw = BinWriter::with_capacity(256);
        igw.push_u32(0);
        igw.push_u32(0);
        igw.push_u32(0);
        igw.push_u32(0);
        igw.push_u32(2);
        igw.push_u32(2);
        igw.push_p3([0.0, 0.0, 0.0]);
        igw.push_p3([0.0, 1.0, 0.0]);
        igw.push_p3([1.0, 0.0, 0.0]);
        igw.push_p3([1.0, 1.0, 0.0]);
        let (st, _) = run_construct_op(CONSTRUCT_OP_INTERPOLATE_GRID, &igw.finish()).unwrap();
        assert_eq!(st, 0);

        let mut ntw = BinWriter::with_capacity(512);
        ntw.push_u32(1); // degree = 1
        ntw.push_u32(1);
        ntw.push_u32(0);
        ntw.push_u32(2);
        ntw.push_u32(2);
        ntw.push_u32(0);
        ntw.push_f64(1e-6);
        write_curve(&mut ntw, &line_curve([0.0, 0.0, 0.0], [1.0, 0.0, 0.0]));
        write_curve(&mut ntw, &line_curve([0.0, 1.0, 0.0], [1.0, 1.0, 0.0]));
        write_curve(&mut ntw, &line_curve([0.0, 0.0, 0.0], [0.0, 1.0, 0.0]));
        write_curve(&mut ntw, &line_curve([1.0, 0.0, 0.0], [1.0, 1.0, 0.0]));
        let (st, _) = run_construct_op(CONSTRUCT_OP_NETWORK_SURFACE, &ntw.finish()).unwrap();
        assert_eq!(st, 0);

        // Unknown op IDs return KernelError
        assert!(run_curve_op(99, &[]).is_err());
        assert!(run_surface_op(99, &[]).is_err());
        assert!(run_construct_op(99, &[]).is_err());
    }
}
