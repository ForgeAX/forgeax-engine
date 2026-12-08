//! Scalar C-ABI WASM exports for Phase 4 Freeform blends (`blend_surfaces`, `resolve_blends`)
//! and patch layouts (`resolve_layout`, `build_layout`, `layout_patches`, `check_layout`).
//!
//! Status convention for `-> i32` exports (matching `nurbs.rs`, `freeform_eval.rs`, and
//! `freeform_tess.rs`):
//! - `0`: succeeded (`rt.last_blob` holds the compact little-endian output payload)
//! - `1`: domain/validation error (`rt.last_blob` holds structured `BevelError` JSON)
//! - `< 0`: kernel/FFI error (`rt.last_error_*` holds `KernelError`)

use std::collections::BTreeMap;
use std::fmt::Write as _;

use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::freeform::blend::{
    blend_surfaces, resolve_blends, BlendOptions, BlendRadius, BlendResolveReport, BlendResult,
    ResolveBlendsResult, SurfaceBlend, SurfaceCorner,
};
use forgeax_modeling_kernel::freeform::layout::{
    build_layout, check_layout, layout_patches, resolve_layout, BuildLayoutResult,
    LayoutCheckOptions, LayoutEdge, LayoutFit, LayoutFitSpec, LayoutHighlightOptions, LayoutPatch,
    LayoutReport, LayoutSide, LayoutSides, LayoutState, MirrorAxis, PatchLayoutSpec, PatchRole,
    ResolvedLayout, SideRef,
};
use forgeax_modeling_kernel::freeform::quality_edge::FeatureLine;
use forgeax_modeling_kernel::freeform::types::{
    BevelError, Continuity, DomainRegion, DomainRegionKind, NurbsCurve, NurbsSurface, OrthoView,
    PatchInflections, PatchSide, PatchSupport, PatchTransition, Point2, Region2, Shape2,
    SurfaceImprint, SurfacePatch, TransitionContinuity, TransitionKind, P3,
};
use forgeax_modeling_kernel::nurbs::fit::{Fairing, FitBoundaries, FitParameters};
use forgeax_modeling_kernel::nurbs::types::Parametrization;
use forgeax_modeling_kernel::ops::packet::OpDiagnosticMsg;

use crate::kernel_status;

// ---- Wire Constants (matched with packages/modeling-kernel/src/freeform-blend.ts) ---------

const CURVE_FLAG_HAS_WEIGHTS: u32 = 1 << 0;
const CURVE_FLAG_EXPLICIT_WEIGHTS_LEN: u32 = 1 << 1;

const SURFACE_FLAG_HAS_WEIGHTS: u32 = 1 << 0;
const SURFACE_FLAG_EXPLICIT_LENGTHS: u32 = 1 << 1;

const DOMAIN_REGION_KIND_UV: u32 = 0;
const DOMAIN_REGION_KIND_VIEW: u32 = 1;
const DOMAIN_REGION_FLAG_HAS_RING: u32 = 1 << 0;

const IMPRINT_FLAG_HAS_ROLE: u32 = 1 << 0;
const IMPRINT_FLAG_HAS_TAG: u32 = 1 << 1;
const IMPRINT_FLAG_HAS_MATERIAL: u32 = 1 << 2;

const PATCH_FLAG_HAS_NAME: u32 = 1 << 0;
const PATCH_FLAG_FLIP: u32 = 1 << 1;
const PATCH_FLAG_HAS_INFLECTIONS: u32 = 1 << 2;
const PATCH_FLAG_INFLECTIONS_U: u32 = 1 << 3;
const PATCH_FLAG_INFLECTIONS_V: u32 = 1 << 4;
const PATCH_FLAG_HAS_TRANSITION: u32 = 1 << 5;
const PATCH_FLAG_TRANSITION_GAP: u32 = 1 << 6;
const PATCH_FLAG_HAS_SUPPORT: u32 = 1 << 7;

const FEATURE_FLAG_HAS_CONTINUITY: u32 = 1 << 0;
const FEATURE_FLAG_HAS_INFLECTIONS: u32 = 1 << 1;

const BLEND_FLAG_RADIUS_VARIABLE: u32 = 1 << 0;
const BLEND_FLAG_HAS_CONTINUITY: u32 = 1 << 1;
const BLEND_FLAG_HAS_SIDES: u32 = 1 << 2;
const BLEND_FLAG_HAS_STATIONS: u32 = 1 << 3;
const BLEND_FLAG_HAS_CONTROL_POINTS: u32 = 1 << 4;
const BLEND_FLAG_HAS_TOLERANCE: u32 = 1 << 5;

const SURFACE_BLEND_FLAG_HAS_NAME: u32 = 1 << 0;

const CORNER_FLAG_HAS_CONTINUITY: u32 = 1 << 0;
const CORNER_FLAG_HAS_NAME: u32 = 1 << 1;

const LAYOUT_OP_RESOLVE: u32 = 0;
const LAYOUT_OP_BUILD: u32 = 1;
const LAYOUT_OP_PATCHES: u32 = 2;
const LAYOUT_OP_CHECK: u32 = 3;

const LSPEC_FLAG_HAS_NAME: u32 = 1 << 0;

const LPATCH_FLAG_HAS_DEGREE: u32 = 1 << 0;
const LPATCH_FLAG_HAS_NET: u32 = 1 << 1;
const LPATCH_FLAG_HAS_PANEL: u32 = 1 << 2;
const LPATCH_FLAG_HAS_SURFACE: u32 = 1 << 3;
const LPATCH_FLAG_HAS_FIT: u32 = 1 << 4;
const LPATCH_FLAG_FLIP: u32 = 1 << 5;
const LPATCH_FLAG_HAS_INFLECTIONS: u32 = 1 << 6;
const LPATCH_FLAG_INFLECTIONS_U: u32 = 1 << 7;
const LPATCH_FLAG_INFLECTIONS_V: u32 = 1 << 8;
const LPATCH_FLAG_HAS_TRANSITION: u32 = 1 << 9;
const LPATCH_FLAG_TRANSITION_GAP: u32 = 1 << 10;
const LPATCH_FLAG_HAS_SUPPORT: u32 = 1 << 11;
const LPATCH_FLAG_SIDE_U0: u32 = 1 << 12;
const LPATCH_FLAG_SIDE_U1: u32 = 1 << 13;
const LPATCH_FLAG_SIDE_V0: u32 = 1 << 14;
const LPATCH_FLAG_SIDE_V1: u32 = 1 << 15;

const LAYOUT_SIDE_TO: u32 = 0;
const LAYOUT_SIDE_FEATURE: u32 = 1;
const LAYOUT_SIDE_MIRROR: u32 = 2;
const LAYOUT_SIDE_FREE: u32 = 3;
const LAYOUT_SIDE_FLAG_HAS_FEATURE: u32 = 1 << 0;
const LAYOUT_SIDE_FLAG_HAS_CONTINUITY: u32 = 1 << 1;

const LFIT_FLAG_HAS_MAX_ERROR: u32 = 1 << 0;
const LFIT_FLAG_HAS_MAX_NET: u32 = 1 << 1;
const LFIT_FLAG_HAS_FAIR: u32 = 1 << 2;
const LFIT_FLAG_HAS_PARAM_KIND: u32 = 1 << 3;
const LFIT_FLAG_HAS_PARAMETERS: u32 = 1 << 4;
const LFIT_FLAG_HAS_BOUNDARY_U0: u32 = 1 << 5;
const LFIT_FLAG_HAS_BOUNDARY_U1: u32 = 1 << 6;
const LFIT_FLAG_HAS_BOUNDARY_V0: u32 = 1 << 7;
const LFIT_FLAG_HAS_BOUNDARY_V1: u32 = 1 << 8;
const LFIT_FLAG_RAGGED_GRID: u32 = 1 << 9;

const LCHECK_FLAG_POSITION: u32 = 1 << 0;
const LCHECK_FLAG_ANGLE: u32 = 1 << 1;
const LCHECK_FLAG_CURVATURE: u32 = 1 << 2;
const LCHECK_FLAG_TRANSITION_CURVATURE: u32 = 1 << 3;
const LCHECK_FLAG_RATE: u32 = 1 << 4;
const LCHECK_FLAG_FEATURE_TOLERANCE: u32 = 1 << 5;
const LCHECK_FLAG_FIT_TOLERANCE: u32 = 1 << 6;
const LCHECK_FLAG_HIGHLIGHT_PARALLEL: u32 = 1 << 7;
const LCHECK_FLAG_HIGHLIGHT_ACROSS: u32 = 1 << 8;
const LCHECK_FLAG_CORNER_ANGLE: u32 = 1 << 9;
const LCHECK_FLAG_SHORT_SIDE: u32 = 1 << 10;

const LSTATE_HAS_BUILT: u32 = 1 << 0;
const LSTATE_HAS_FITS: u32 = 1 << 1;
const LSTATE_HAS_CORNERS: u32 = 1 << 2;

const LFIT_RES_CONVERGED: u32 = 1 << 0;
const LFIT_RES_HAS_MAX_ERROR: u32 = 1 << 1;

// ---- Low-Level Memory, Error & JSON Formatting Helpers ------------------------------------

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

fn push_json_str(out: &mut String, s: &str) {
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
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    push_json_str(&mut out, s);
    out
}

fn push_json_f64(out: &mut String, v: f64) {
    if v.is_finite() {
        let _ = write!(out, "{v}");
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            out.push_str("\"Infinity\"");
        } else {
            out.push_str("\"-Infinity\"");
        }
    } else {
        out.push_str("\"NaN\"");
    }
}

fn push_json_p2(out: &mut String, p: Point2) {
    out.push('[');
    push_json_f64(out, p[0]);
    out.push(',');
    push_json_f64(out, p[1]);
    out.push(']');
}

fn push_json_ring(out: &mut String, ring: &[Point2]) {
    out.push('[');
    for (i, &p) in ring.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_json_p2(out, p);
    }
    out.push(']');
}

fn serialize_bevel_err(be: &BevelError) -> Vec<u8> {
    let hint = match &be.hint {
        Some(h) => json_escape(h),
        None => "null".to_string(),
    };
    let msg = json_escape(&be.message);
    let detail = if be.detail_json.trim().is_empty() {
        "{}"
    } else {
        be.detail_json.as_str()
    };
    format!(
        "{{\"code\":{},\"message\":{},\"expected\":{},\"detail\":{},\"hint\":{}}}",
        json_escape(be.code),
        msg,
        msg,
        detail,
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

// ---- Binary Reader & Writer ---------------------------------------------------------------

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

    fn u32(&mut self) -> Option<u32> {
        let b = self.take(4)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn f64(&mut self) -> Option<f64> {
        let b = self.take(8)?;
        Some(f64::from_bits(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ])))
    }

    fn f64_vec(&mut self, count: usize) -> Option<Vec<f64>> {
        let byte_len = count.checked_mul(8)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for c in raw.chunks_exact(8) {
            out.push(f64::from_bits(u64::from_le_bytes([
                c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7],
            ])));
        }
        Some(out)
    }

    fn p2_vec(&mut self, count: usize) -> Option<Vec<Point2>> {
        let byte_len = count.checked_mul(16)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for c in raw.chunks_exact(16) {
            let x = f64::from_bits(u64::from_le_bytes(c[0..8].try_into().ok()?));
            let y = f64::from_bits(u64::from_le_bytes(c[8..16].try_into().ok()?));
            out.push([x, y]);
        }
        Some(out)
    }

    fn p3_vec(&mut self, count: usize) -> Option<Vec<P3>> {
        let byte_len = count.checked_mul(24)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for c in raw.chunks_exact(24) {
            let x = f64::from_bits(u64::from_le_bytes(c[0..8].try_into().ok()?));
            let y = f64::from_bits(u64::from_le_bytes(c[8..16].try_into().ok()?));
            let z = f64::from_bits(u64::from_le_bytes(c[16..24].try_into().ok()?));
            out.push([x, y, z]);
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

    fn push_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_bits().to_le_bytes());
    }

    fn push_f64_slice(&mut self, s: &[f64]) {
        for &v in s {
            self.push_f64(v);
        }
    }

    fn push_p2(&mut self, p: Point2) {
        self.push_f64(p[0]);
        self.push_f64(p[1]);
    }

    fn push_p3(&mut self, p: P3) {
        self.push_f64(p[0]);
        self.push_f64(p[1]);
        self.push_f64(p[2]);
    }

    fn push_bytes(&mut self, s: &[u8]) {
        self.buf.extend_from_slice(s);
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

// ---- Shared Compact NURBS Curve / Surface Wire Codecs (byte-identical to nurbs.rs) --------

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

// ---- Enum Codecs --------------------------------------------------------------------------

fn encode_side(side: PatchSide) -> u32 {
    match side {
        PatchSide::U0 => 0,
        PatchSide::U1 => 1,
        PatchSide::V0 => 2,
        PatchSide::V1 => 3,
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

fn decode_transition_kind(v: u32) -> Result<TransitionKind, KernelError> {
    match v {
        0 => Ok(TransitionKind::Blend),
        1 => Ok(TransitionKind::Corner),
        _ => Err(KernelError::invalid_value(
            "transition.kind",
            "expected 0 (blend) or 1 (corner)",
        )),
    }
}

fn decode_transition_continuity(v: u32) -> Result<TransitionContinuity, KernelError> {
    match v {
        0 => Ok(TransitionContinuity::G1),
        1 => Ok(TransitionContinuity::G2),
        _ => Err(KernelError::invalid_value(
            "continuity",
            "expected 0 (G1) or 1 (G2)",
        )),
    }
}

fn decode_ortho_view(v: u32) -> Result<OrthoView, KernelError> {
    match v {
        0 => Ok(OrthoView::Front),
        1 => Ok(OrthoView::Back),
        2 => Ok(OrthoView::Right),
        3 => Ok(OrthoView::Left),
        4 => Ok(OrthoView::Top),
        5 => Ok(OrthoView::Bottom),
        _ => Err(KernelError::invalid_value(
            "view",
            "expected 0..5 orthographic view id",
        )),
    }
}

fn decode_patch_role(v: u32) -> Result<PatchRole, KernelError> {
    match v {
        0 => Ok(PatchRole::Primary),
        1 => Ok(PatchRole::Secondary),
        2 => Ok(PatchRole::Glass),
        3 => Ok(PatchRole::Transition),
        4 => Ok(PatchRole::Corner),
        _ => Err(KernelError::invalid_value(
            "role",
            "expected 0..4 patch role id",
        )),
    }
}

fn decode_mirror_axis(v: u32) -> Result<MirrorAxis, KernelError> {
    match v {
        0 => Ok(MirrorAxis::X),
        1 => Ok(MirrorAxis::Y),
        2 => Ok(MirrorAxis::Z),
        _ => Err(KernelError::invalid_value(
            "mirror",
            "expected 0 (x), 1 (y), or 2 (z)",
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

// ---- Shared Domain Region, Imprint, SurfacePatch & FeatureLine Decoders -------------------

fn decode_region2(r: &mut BinReader<'_>, field: &'static str) -> Result<Region2, KernelError> {
    let shape_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed(field))?;
    if r.remaining() < shape_count.saturating_mul(8) {
        return Err(malformed(field));
    }
    let mut shapes = Vec::with_capacity(shape_count);
    for _ in 0..shape_count {
        let outer_len = r.u32().ok_or_else(|| malformed(field))? as usize;
        let hole_count = r.u32().ok_or_else(|| malformed(field))? as usize;
        let outer = r.p2_vec(outer_len).ok_or_else(|| malformed(field))?;
        if r.remaining() < hole_count.saturating_mul(8) {
            return Err(malformed(field));
        }
        let mut holes = Vec::with_capacity(hole_count);
        for _ in 0..hole_count {
            let hole_len = r.u32().ok_or_else(|| malformed(field))? as usize;
            let _hpad = r.u32().ok_or_else(|| malformed(field))?;
            let hole = r.p2_vec(hole_len).ok_or_else(|| malformed(field))?;
            holes.push(hole);
        }
        shapes.push(Shape2 { outer, holes });
    }
    Ok(shapes)
}

fn decode_domain_region(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<DomainRegion, KernelError> {
    let kind_tag = r.u32().ok_or_else(|| malformed(field))?;
    let view_tag = r.u32().ok_or_else(|| malformed(field))?;
    let flags = r.u32().ok_or_else(|| malformed(field))?;
    let _pad = r.u32().ok_or_else(|| malformed(field))?;
    let ring_val = r.f64().ok_or_else(|| malformed(field))?;
    let region = decode_region2(r, field)?;
    let kind = match kind_tag {
        DOMAIN_REGION_KIND_UV => DomainRegionKind::Uv(region),
        DOMAIN_REGION_KIND_VIEW => DomainRegionKind::View {
            view: decode_ortho_view(view_tag)?,
            region,
        },
        _ => {
            return Err(KernelError::invalid_value(
                "domainRegion.kind",
                "expected 0 (uv) or 1 (view)",
            ));
        }
    };
    Ok(DomainRegion {
        kind,
        ring: ((flags & DOMAIN_REGION_FLAG_HAS_RING) != 0).then_some(ring_val),
    })
}

fn decode_surface_imprint(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<SurfaceImprint, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed(field))?;
    let _pad = r.u32().ok_or_else(|| malformed(field))?;
    let region = decode_domain_region(r, field)?;
    let role = if (flags & IMPRINT_FLAG_HAS_ROLE) != 0 {
        Some(r.utf8_str().ok_or_else(|| malformed(field))?)
    } else {
        None
    };
    let tag = if (flags & IMPRINT_FLAG_HAS_TAG) != 0 {
        Some(r.utf8_str().ok_or_else(|| malformed(field))?)
    } else {
        None
    };
    let material = if (flags & IMPRINT_FLAG_HAS_MATERIAL) != 0 {
        Some(r.utf8_str().ok_or_else(|| malformed(field))?)
    } else {
        None
    };
    Ok(SurfaceImprint {
        region,
        role,
        tag,
        material,
    })
}

fn decode_patch_extras(
    r: &mut BinReader<'_>,
    has_inflections: bool,
    has_inf_u: bool,
    has_inf_v: bool,
    has_transition: bool,
    has_tr_gap: bool,
    has_support: bool,
    field: &'static str,
) -> Result<
    (
        Option<PatchInflections>,
        Option<PatchTransition>,
        Option<PatchSupport>,
    ),
    KernelError,
> {
    let inflections = if has_inflections {
        let u_val = r.u32().ok_or_else(|| malformed(field))? as usize;
        let v_val = r.u32().ok_or_else(|| malformed(field))? as usize;
        Some(PatchInflections {
            u: has_inf_u.then_some(u_val),
            v: has_inf_v.then_some(v_val),
        })
    } else {
        None
    };

    let transition = if has_transition {
        let kind_tag = r.u32().ok_or_else(|| malformed(field))?;
        let cont_tag = r.u32().ok_or_else(|| malformed(field))?;
        let gap_val = r.f64().ok_or_else(|| malformed(field))?;
        Some(PatchTransition {
            kind: decode_transition_kind(kind_tag)?,
            continuity: decode_transition_continuity(cont_tag)?,
            gap: has_tr_gap.then_some(gap_val),
        })
    } else {
        None
    };

    let support = if has_support {
        let side_count = r.u32().ok_or_else(|| malformed(field))? as usize;
        let offset_count = r.u32().ok_or_else(|| malformed(field))? as usize;
        if r.remaining() < side_count.saturating_mul(4) {
            return Err(malformed(field));
        }
        let mut sides = Vec::with_capacity(side_count);
        for _ in 0..side_count {
            let tag = r.u32().ok_or_else(|| malformed(field))?;
            sides.push(decode_side(tag)?);
        }
        r.align8().ok_or_else(|| malformed(field))?;
        let offsets = r.f64_vec(offset_count).ok_or_else(|| malformed(field))?;
        Some(PatchSupport { sides, offsets })
    } else {
        None
    };

    Ok((inflections, transition, support))
}

fn decode_surface_patch(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<SurfacePatch, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed(field))?;
    let trim_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let imprint_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed(field))?;

    let surface = decode_surface(r).ok_or_else(|| malformed(field))?;
    let name = if (flags & PATCH_FLAG_HAS_NAME) != 0 {
        Some(r.utf8_str().ok_or_else(|| malformed(field))?)
    } else {
        None
    };

    if r.remaining() < trim_count.saturating_mul(24) {
        return Err(malformed(field));
    }
    let mut trims = Vec::with_capacity(trim_count);
    for _ in 0..trim_count {
        trims.push(decode_domain_region(r, field)?);
    }

    if r.remaining() < imprint_count.saturating_mul(32) {
        return Err(malformed(field));
    }
    let mut imprints = Vec::with_capacity(imprint_count);
    for _ in 0..imprint_count {
        imprints.push(decode_surface_imprint(r, field)?);
    }

    let (inflections, transition, support) = decode_patch_extras(
        r,
        (flags & PATCH_FLAG_HAS_INFLECTIONS) != 0,
        (flags & PATCH_FLAG_INFLECTIONS_U) != 0,
        (flags & PATCH_FLAG_INFLECTIONS_V) != 0,
        (flags & PATCH_FLAG_HAS_TRANSITION) != 0,
        (flags & PATCH_FLAG_TRANSITION_GAP) != 0,
        (flags & PATCH_FLAG_HAS_SUPPORT) != 0,
        field,
    )?;

    Ok(SurfacePatch {
        surface,
        name,
        trims,
        imprints,
        flip: (flags & PATCH_FLAG_FLIP) != 0,
        inflections,
        transition,
        support,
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
        let ranges = r.p2_vec(range_count).ok_or_else(|| malformed("featureLine"))?;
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

// ---- Blend & Corner Decoders --------------------------------------------------------------

fn decode_blend_options(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<BlendOptions, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed(field))?;
    let continuity_tag = r.u32().ok_or_else(|| malformed(field))?;
    let side_a_tag = r.u32().ok_or_else(|| malformed(field))?;
    let side_b_tag = r.u32().ok_or_else(|| malformed(field))?;
    let stations_val = r.u32().ok_or_else(|| malformed(field))? as usize;
    let control_points_val = r.u32().ok_or_else(|| malformed(field))? as usize;
    let station_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed(field))?;
    let radius_const = r.f64().ok_or_else(|| malformed(field))?;
    let tolerance_val = r.f64().ok_or_else(|| malformed(field))?;

    let radius = if (flags & BLEND_FLAG_RADIUS_VARIABLE) != 0 {
        let stations = r.p2_vec(station_count).ok_or_else(|| malformed(field))?;
        BlendRadius::Variable(stations)
    } else {
        BlendRadius::Constant(radius_const)
    };

    let continuity = if (flags & BLEND_FLAG_HAS_CONTINUITY) != 0 {
        Some(decode_transition_continuity(continuity_tag)?)
    } else {
        None
    };

    let sides = if (flags & BLEND_FLAG_HAS_SIDES) != 0 {
        Some([decode_side(side_a_tag)?, decode_side(side_b_tag)?])
    } else {
        None
    };

    Ok(BlendOptions {
        radius,
        continuity,
        sides,
        stations: ((flags & BLEND_FLAG_HAS_STATIONS) != 0).then_some(stations_val),
        control_points: ((flags & BLEND_FLAG_HAS_CONTROL_POINTS) != 0)
            .then_some(control_points_val),
        tolerance: ((flags & BLEND_FLAG_HAS_TOLERANCE) != 0).then_some(tolerance_val),
    })
}

fn decode_surface_blend(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<SurfaceBlend, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed(field))?;
    let _pad = r.u32().ok_or_else(|| malformed(field))?;
    let a = r.utf8_str().ok_or_else(|| malformed(field))?;
    let b = r.utf8_str().ok_or_else(|| malformed(field))?;
    let name = if (flags & SURFACE_BLEND_FLAG_HAS_NAME) != 0 {
        Some(r.utf8_str().ok_or_else(|| malformed(field))?)
    } else {
        None
    };
    let options = decode_blend_options(r, field)?;
    Ok(SurfaceBlend {
        between: [a, b],
        name,
        options,
    })
}

fn decode_surface_corner(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<SurfaceCorner, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed(field))?;
    let cont_tag = r.u32().ok_or_else(|| malformed(field))?;
    let blend_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed(field))?;
    let setback = r.f64().ok_or_else(|| malformed(field))?;

    if r.remaining() < blend_count.saturating_mul(8) {
        return Err(malformed(field));
    }
    let mut blends = Vec::with_capacity(blend_count);
    for _ in 0..blend_count {
        blends.push(r.utf8_str().ok_or_else(|| malformed(field))?);
    }
    let name = if (flags & CORNER_FLAG_HAS_NAME) != 0 {
        Some(r.utf8_str().ok_or_else(|| malformed(field))?)
    } else {
        None
    };
    let continuity = if (flags & CORNER_FLAG_HAS_CONTINUITY) != 0 {
        Some(decode_transition_continuity(cont_tag)?)
    } else {
        None
    };
    Ok(SurfaceCorner {
        blends,
        setback,
        continuity,
        name,
    })
}

// ---- Layout Decoders ----------------------------------------------------------------------

fn decode_point_grid(
    r: &mut BinReader<'_>,
    n_rows: usize,
    n_cols: usize,
    ragged: bool,
) -> Option<Vec<Vec<P3>>> {
    let mut rows = Vec::with_capacity(n_rows);
    if ragged {
        if r.remaining() < n_rows.saturating_mul(8) {
            return None;
        }
        for _ in 0..n_rows {
            let row_len = r.u32()? as usize;
            let _pad = r.u32()?;
            rows.push(r.p3_vec(row_len)?);
        }
    } else {
        let total = n_rows.checked_mul(n_cols)?;
        let flat = r.p3_vec(total)?;
        if n_cols == 0 {
            for _ in 0..n_rows {
                rows.push(Vec::new());
            }
        } else {
            for chunk in flat.chunks_exact(n_cols) {
                rows.push(chunk.to_vec());
            }
        }
    }
    Some(rows)
}

fn decode_layout_fit_spec(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<LayoutFitSpec, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed(field))?;
    let max_net_u = r.u32().ok_or_else(|| malformed(field))? as usize;
    let max_net_v = r.u32().ok_or_else(|| malformed(field))? as usize;
    let param_kind_val = r.u32().ok_or_else(|| malformed(field))?;
    let n_rows = r.u32().ok_or_else(|| malformed(field))? as usize;
    let n_cols = r.u32().ok_or_else(|| malformed(field))? as usize;
    let n_pu = r.u32().ok_or_else(|| malformed(field))? as usize;
    let n_pv = r.u32().ok_or_else(|| malformed(field))? as usize;
    let max_error_val = r.f64().ok_or_else(|| malformed(field))?;
    let fair_stretch = r.f64().ok_or_else(|| malformed(field))?;
    let fair_bend = r.f64().ok_or_else(|| malformed(field))?;
    let fair_rate = r.f64().ok_or_else(|| malformed(field))?;

    let points = decode_point_grid(r, n_rows, n_cols, (flags & LFIT_FLAG_RAGGED_GRID) != 0)
        .ok_or_else(|| malformed(field))?;

    let parameters = if (flags & LFIT_FLAG_HAS_PARAMETERS) != 0 {
        let u = r.f64_vec(n_pu).ok_or_else(|| malformed(field))?;
        let v = r.f64_vec(n_pv).ok_or_else(|| malformed(field))?;
        Some(FitParameters { u, v })
    } else {
        None
    };

    let boundaries = FitBoundaries {
        u0: if (flags & LFIT_FLAG_HAS_BOUNDARY_U0) != 0 {
            Some(decode_curve(r).ok_or_else(|| malformed(field))?)
        } else {
            None
        },
        u1: if (flags & LFIT_FLAG_HAS_BOUNDARY_U1) != 0 {
            Some(decode_curve(r).ok_or_else(|| malformed(field))?)
        } else {
            None
        },
        v0: if (flags & LFIT_FLAG_HAS_BOUNDARY_V0) != 0 {
            Some(decode_curve(r).ok_or_else(|| malformed(field))?)
        } else {
            None
        },
        v1: if (flags & LFIT_FLAG_HAS_BOUNDARY_V1) != 0 {
            Some(decode_curve(r).ok_or_else(|| malformed(field))?)
        } else {
            None
        },
    };

    let parametrization = if (flags & LFIT_FLAG_HAS_PARAM_KIND) != 0 {
        Some(decode_parametrization(param_kind_val)?)
    } else {
        None
    };

    Ok(LayoutFitSpec {
        points,
        max_error: ((flags & LFIT_FLAG_HAS_MAX_ERROR) != 0).then_some(max_error_val),
        max_net: ((flags & LFIT_FLAG_HAS_MAX_NET) != 0).then_some([max_net_u, max_net_v]),
        fair: ((flags & LFIT_FLAG_HAS_FAIR) != 0).then_some(Fairing {
            stretch: fair_stretch,
            bend: fair_bend,
            rate: fair_rate,
        }),
        boundaries,
        parametrization,
        parameters,
    })
}

fn decode_layout_side(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<LayoutSide, KernelError> {
    let kind = r.u32().ok_or_else(|| malformed(field))?;
    let arg0 = r.u32().ok_or_else(|| malformed(field))?;
    let arg1 = r.u32().ok_or_else(|| malformed(field))?;
    let flags = r.u32().ok_or_else(|| malformed(field))?;
    match kind {
        LAYOUT_SIDE_TO => {
            let continuity = decode_continuity(arg0)?;
            let target_count = arg1 as usize;
            if r.remaining() < target_count.saturating_mul(16) {
                return Err(malformed(field));
            }
            let mut targets = Vec::with_capacity(target_count);
            for _ in 0..target_count {
                let side_tag = r.u32().ok_or_else(|| malformed(field))?;
                let _pad = r.u32().ok_or_else(|| malformed(field))?;
                let id = r.utf8_str().ok_or_else(|| malformed(field))?;
                targets.push(SideRef {
                    id,
                    side: decode_side(side_tag)?,
                });
            }
            let feature = if (flags & LAYOUT_SIDE_FLAG_HAS_FEATURE) != 0 {
                Some(r.utf8_str().ok_or_else(|| malformed(field))?)
            } else {
                None
            };
            Ok(LayoutSide::To {
                targets,
                continuity,
                feature,
            })
        }
        LAYOUT_SIDE_FEATURE => {
            let feature = r.utf8_str().ok_or_else(|| malformed(field))?;
            Ok(LayoutSide::Feature(feature))
        }
        LAYOUT_SIDE_MIRROR => {
            let axis = decode_mirror_axis(arg0)?;
            let continuity = if (flags & LAYOUT_SIDE_FLAG_HAS_CONTINUITY) != 0 {
                Some(decode_continuity(arg1)?)
            } else {
                None
            };
            Ok(LayoutSide::Mirror { axis, continuity })
        }
        LAYOUT_SIDE_FREE => Ok(LayoutSide::Free),
        _ => Err(KernelError::invalid_value(
            "layoutSide.kind",
            "expected 0 (to), 1 (feature), 2 (mirror), or 3 (free)",
        )),
    }
}

fn decode_layout_patch(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<LayoutPatch, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed(field))?;
    let role_tag = r.u32().ok_or_else(|| malformed(field))?;
    let deg_u = r.u32().ok_or_else(|| malformed(field))? as usize;
    let deg_v = r.u32().ok_or_else(|| malformed(field))? as usize;
    let net_u = r.u32().ok_or_else(|| malformed(field))? as usize;
    let net_v = r.u32().ok_or_else(|| malformed(field))? as usize;
    let trim_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let imprint_count = r.u32().ok_or_else(|| malformed(field))? as usize;

    let role = decode_patch_role(role_tag)?;
    let id = r.utf8_str().ok_or_else(|| malformed(field))?;
    let panel = if (flags & LPATCH_FLAG_HAS_PANEL) != 0 {
        Some(r.utf8_str().ok_or_else(|| malformed(field))?)
    } else {
        None
    };
    let surface = if (flags & LPATCH_FLAG_HAS_SURFACE) != 0 {
        Some(decode_surface(r).ok_or_else(|| malformed(field))?)
    } else {
        None
    };
    let fit = if (flags & LPATCH_FLAG_HAS_FIT) != 0 {
        Some(decode_layout_fit_spec(r, field)?)
    } else {
        None
    };

    let mut sides = LayoutSides::default();
    if (flags & LPATCH_FLAG_SIDE_U0) != 0 {
        sides.u0 = Some(decode_layout_side(r, field)?);
    }
    if (flags & LPATCH_FLAG_SIDE_U1) != 0 {
        sides.u1 = Some(decode_layout_side(r, field)?);
    }
    if (flags & LPATCH_FLAG_SIDE_V0) != 0 {
        sides.v0 = Some(decode_layout_side(r, field)?);
    }
    if (flags & LPATCH_FLAG_SIDE_V1) != 0 {
        sides.v1 = Some(decode_layout_side(r, field)?);
    }

    if r.remaining() < trim_count.saturating_mul(24) {
        return Err(malformed(field));
    }
    let mut trims = Vec::with_capacity(trim_count);
    for _ in 0..trim_count {
        trims.push(decode_domain_region(r, field)?);
    }

    if r.remaining() < imprint_count.saturating_mul(32) {
        return Err(malformed(field));
    }
    let mut imprints = Vec::with_capacity(imprint_count);
    for _ in 0..imprint_count {
        imprints.push(decode_surface_imprint(r, field)?);
    }

    let (inflections, transition, support) = decode_patch_extras(
        r,
        (flags & LPATCH_FLAG_HAS_INFLECTIONS) != 0,
        (flags & LPATCH_FLAG_INFLECTIONS_U) != 0,
        (flags & LPATCH_FLAG_INFLECTIONS_V) != 0,
        (flags & LPATCH_FLAG_HAS_TRANSITION) != 0,
        (flags & LPATCH_FLAG_TRANSITION_GAP) != 0,
        (flags & LPATCH_FLAG_HAS_SUPPORT) != 0,
        field,
    )?;

    Ok(LayoutPatch {
        id,
        role,
        degree: ((flags & LPATCH_FLAG_HAS_DEGREE) != 0).then_some([deg_u, deg_v]),
        net: ((flags & LPATCH_FLAG_HAS_NET) != 0).then_some([net_u, net_v]),
        panel,
        surface,
        fit,
        sides,
        trims,
        imprints,
        flip: (flags & LPATCH_FLAG_FLIP) != 0,
        inflections,
        transition,
        support,
    })
}

fn decode_layout_spec(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<PatchLayoutSpec, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed(field))?;
    let patch_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let feature_line_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let blend_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let corner_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed(field))?;

    let name = if (flags & LSPEC_FLAG_HAS_NAME) != 0 {
        Some(r.utf8_str().ok_or_else(|| malformed(field))?)
    } else {
        None
    };

    if r.remaining() < patch_count.saturating_mul(32) {
        return Err(malformed(field));
    }
    let mut patches = Vec::with_capacity(patch_count);
    for _ in 0..patch_count {
        patches.push(decode_layout_patch(r, field)?);
    }

    if r.remaining() < feature_line_count.saturating_mul(8) {
        return Err(malformed(field));
    }
    let mut feature_lines = Vec::with_capacity(feature_line_count);
    for _ in 0..feature_line_count {
        feature_lines.push(r.utf8_str().ok_or_else(|| malformed(field))?);
    }

    if r.remaining() < blend_count.saturating_mul(56) {
        return Err(malformed(field));
    }
    let mut blends = Vec::with_capacity(blend_count);
    for _ in 0..blend_count {
        blends.push(decode_surface_blend(r, field)?);
    }

    if r.remaining() < corner_count.saturating_mul(24) {
        return Err(malformed(field));
    }
    let mut corners = Vec::with_capacity(corner_count);
    for _ in 0..corner_count {
        corners.push(decode_surface_corner(r, field)?);
    }

    Ok(PatchLayoutSpec {
        name,
        patches,
        feature_lines,
        blends,
        corners,
    })
}

fn decode_resolved_layout(
    r: &mut BinReader<'_>,
    field: &'static str,
) -> Result<ResolvedLayout, KernelError> {
    let edge_count = r.u32().ok_or_else(|| malformed(field))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed(field))?;
    let name = r.utf8_str().ok_or_else(|| malformed(field))?;
    let spec = decode_layout_spec(r, field)?;
    if r.remaining() < edge_count.saturating_mul(24) {
        return Err(malformed(field));
    }
    let mut edges = Vec::with_capacity(edge_count);
    for _ in 0..edge_count {
        let side_a = decode_side(r.u32().ok_or_else(|| malformed(field))?)?;
        let side_b = decode_side(r.u32().ok_or_else(|| malformed(field))?)?;
        let continuity = decode_continuity(r.u32().ok_or_else(|| malformed(field))?)?;
        let partial = r.u32().ok_or_else(|| malformed(field))? != 0;
        let a = r.utf8_str().ok_or_else(|| malformed(field))?;
        let b = r.utf8_str().ok_or_else(|| malformed(field))?;
        edges.push(LayoutEdge {
            a,
            side_a,
            b,
            side_b,
            continuity,
            partial,
        });
    }
    Ok(ResolvedLayout { name, spec, edges })
}

fn decode_named_surface_map(
    r: &mut BinReader<'_>,
    count: usize,
    field: &'static str,
) -> Result<BTreeMap<String, NurbsSurface>, KernelError> {
    if r.remaining() < count.saturating_mul(40) {
        return Err(malformed(field));
    }
    let mut map = BTreeMap::new();
    for _ in 0..count {
        let id = r.utf8_str().ok_or_else(|| malformed(field))?;
        let surface = decode_surface(r).ok_or_else(|| malformed(field))?;
        map.insert(id, surface);
    }
    Ok(map)
}

// ---- Output Encoders (Binary + JSON) ------------------------------------------------------

fn push_region2_json(out: &mut String, region: &[Shape2]) {
    out.push('[');
    for (i, shape) in region.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"outer\":");
        push_json_ring(out, &shape.outer);
        if !shape.holes.is_empty() {
            out.push_str(",\"holes\":[");
            for (j, hole) in shape.holes.iter().enumerate() {
                if j > 0 {
                    out.push(',');
                }
                push_json_ring(out, hole);
            }
            out.push(']');
        }
        out.push('}');
    }
    out.push(']');
}

fn push_domain_region_json(out: &mut String, region: &DomainRegion) {
    out.push('{');
    match &region.kind {
        DomainRegionKind::Uv(shapes) => {
            out.push_str("\"uv\":");
            push_region2_json(out, shapes);
        }
        DomainRegionKind::View {
            view,
            region: shapes,
        } => {
            out.push_str("\"view\":");
            push_json_str(out, view.as_str());
            out.push_str(",\"region\":");
            push_region2_json(out, shapes);
        }
    }
    if let Some(ring) = region.ring {
        out.push_str(",\"ring\":");
        push_json_f64(out, ring);
    }
    out.push('}');
}

fn push_imprint_json(out: &mut String, imprint: &SurfaceImprint) {
    out.push_str("{\"region\":");
    push_domain_region_json(out, &imprint.region);
    if let Some(role) = &imprint.role {
        out.push_str(",\"role\":");
        push_json_str(out, role);
    }
    if let Some(tag) = &imprint.tag {
        out.push_str(",\"tag\":");
        push_json_str(out, tag);
    }
    if let Some(material) = &imprint.material {
        out.push_str(",\"material\":");
        push_json_str(out, material);
    }
    out.push('}');
}

fn push_patch_meta_json(out: &mut String, patch: &SurfacePatch) {
    out.push('{');
    let mut first = true;
    let mut comma = |s: &mut String| {
        if !first {
            s.push(',');
        }
        first = false;
    };
    if let Some(name) = &patch.name {
        comma(out);
        out.push_str("\"name\":");
        push_json_str(out, name);
    }
    if !patch.trims.is_empty() {
        comma(out);
        out.push_str("\"trims\":[");
        for (i, trim) in patch.trims.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_domain_region_json(out, trim);
        }
        out.push(']');
    }
    if !patch.imprints.is_empty() {
        comma(out);
        out.push_str("\"imprints\":[");
        for (i, imprint) in patch.imprints.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_imprint_json(out, imprint);
        }
        out.push(']');
    }
    if patch.flip {
        comma(out);
        out.push_str("\"flip\":true");
    }
    if let Some(inf) = patch.inflections {
        comma(out);
        out.push_str("\"inflections\":{");
        let mut inf_first = true;
        if let Some(u) = inf.u {
            let _ = write!(out, "\"u\":{u}");
            inf_first = false;
        }
        if let Some(v) = inf.v {
            if !inf_first {
                out.push(',');
            }
            let _ = write!(out, "\"v\":{v}");
        }
        out.push('}');
    }
    if let Some(tr) = patch.transition {
        comma(out);
        out.push_str("\"transition\":{\"kind\":");
        push_json_str(out, tr.kind.as_str());
        out.push_str(",\"continuity\":");
        push_json_str(out, tr.continuity.as_str());
        if let Some(gap) = tr.gap {
            out.push_str(",\"gap\":");
            push_json_f64(out, gap);
        }
        out.push('}');
    }
    if let Some(sup) = &patch.support {
        comma(out);
        out.push_str("\"support\":{\"sides\":[");
        for (i, &side) in sup.sides.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_json_str(out, side.as_str());
        }
        out.push_str("],\"offset\":[");
        for (i, &off) in sup.offsets.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_json_f64(out, off);
        }
        out.push_str("]}");
    }
    out.push('}');
}

fn push_diagnostic_json(out: &mut String, diag: &OpDiagnosticMsg) {
    out.push_str("{\"severity\":");
    push_json_str(out, diag.severity);
    out.push_str(",\"message\":");
    push_json_str(out, &diag.message);
    out.push_str(",\"detail\":");
    match &diag.detail_json {
        Some(d) if !d.trim().is_empty() => out.push_str(d.trim()),
        _ => out.push_str("{}"),
    }
    out.push('}');
}

fn encode_blend_result(res: &BlendResult) -> Vec<u8> {
    let cap = 40
        + (res.trim_a.len() + res.trim_b.len()) * 16
        + surface_encoded_bytes(&res.blend);
    let mut w = BinWriter::with_capacity(cap);
    w.push_u32(encode_side(res.sides[0]));
    w.push_u32(encode_side(res.sides[1]));
    w.push_u32(res.trim_a.len() as u32);
    w.push_u32(res.trim_b.len() as u32);
    w.push_f64(res.setback[0]);
    w.push_f64(res.setback[1]);
    w.push_f64(res.gap);
    for &p in &res.trim_a {
        w.push_p2(p);
    }
    for &p in &res.trim_b {
        w.push_p2(p);
    }
    write_surface(&mut w, &res.blend);
    w.finish()
}

fn encode_resolve_blends_output(res: &ResolveBlendsResult) -> Vec<u8> {
    let mut json = String::with_capacity(256);
    json.push_str("{\"patchMetas\":[");
    for (i, p) in res.patches.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        push_patch_meta_json(&mut json, p);
    }
    json.push_str("],\"reports\":[");
    for (i, rep) in res.reports.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        match rep {
            BlendResolveReport::Blend(b) => json.push_str(&b.to_json()),
            BlendResolveReport::Corner(c) => json.push_str(&c.to_json()),
        }
    }
    json.push_str("],\"diagnostics\":[");
    for (i, diag) in res.diagnostics.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        push_diagnostic_json(&mut json, diag);
    }
    json.push_str("]}");

    let jb = json.as_bytes();
    let surf_bytes: usize = res
        .patches
        .iter()
        .map(|p| surface_encoded_bytes(&p.surface))
        .sum();
    let mut w = BinWriter::with_capacity(8 + surf_bytes + jb.len());
    w.push_u32(res.patches.len() as u32);
    w.push_u32(jb.len() as u32);
    for p in &res.patches {
        write_surface(&mut w, &p.surface);
    }
    w.push_bytes(jb);
    w.finish()
}

fn encode_resolved_layout_output(layout: &ResolvedLayout) -> Vec<u8> {
    let mut json = String::with_capacity(256);
    json.push_str("{\"name\":");
    push_json_str(&mut json, &layout.name);
    json.push_str(",\"edges\":[");
    for (i, e) in layout.edges.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        json.push_str("{\"a\":");
        push_json_str(&mut json, &e.a);
        json.push_str(",\"sideA\":");
        push_json_str(&mut json, e.side_a.as_str());
        json.push_str(",\"b\":");
        push_json_str(&mut json, &e.b);
        json.push_str(",\"sideB\":");
        push_json_str(&mut json, e.side_b.as_str());
        json.push_str(",\"continuity\":");
        push_json_str(&mut json, e.continuity.as_str());
        let _ = write!(json, ",\"partial\":{}}}", e.partial);
    }
    json.push_str("]}");
    json.into_bytes()
}

fn encode_build_layout_output(res: &BuildLayoutResult) -> Vec<u8> {
    let mut json = String::with_capacity(256);
    json.push_str("{\"surfaceIds\":[");
    for (i, id) in res.surfaces.keys().enumerate() {
        if i > 0 {
            json.push(',');
        }
        push_json_str(&mut json, id);
    }
    json.push_str("],\"fits\":[");
    for (i, (id, fit)) in res.fits.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        json.push_str("{\"id\":");
        push_json_str(&mut json, id);
        json.push_str(",\"rms\":");
        push_json_f64(&mut json, fit.rms);
        json.push_str(",\"max\":");
        push_json_f64(&mut json, fit.max);
        let _ = write!(json, ",\"converged\":{}", fit.converged);
        if let Some(me) = fit.max_error {
            json.push_str(",\"maxError\":");
            push_json_f64(&mut json, me);
        }
        json.push('}');
    }
    json.push_str("]}");

    let jb = json.as_bytes();
    let surf_bytes: usize = res.surfaces.values().map(surface_encoded_bytes).sum();
    let mut w = BinWriter::with_capacity(8 + surf_bytes + jb.len());
    w.push_u32(res.surfaces.len() as u32);
    w.push_u32(jb.len() as u32);
    for surf in res.surfaces.values() {
        write_surface(&mut w, surf);
    }
    w.push_bytes(jb);
    w.finish()
}

fn encode_layout_patches_output(patches: &[SurfacePatch]) -> Vec<u8> {
    let mut json = String::with_capacity(256);
    json.push('[');
    for (i, p) in patches.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        push_patch_meta_json(&mut json, p);
    }
    json.push(']');

    let jb = json.as_bytes();
    let surf_bytes: usize = patches
        .iter()
        .map(|p| surface_encoded_bytes(&p.surface))
        .sum();
    let mut w = BinWriter::with_capacity(8 + surf_bytes + jb.len());
    w.push_u32(patches.len() as u32);
    w.push_u32(jb.len() as u32);
    for p in patches {
        write_surface(&mut w, &p.surface);
    }
    w.push_bytes(jb);
    w.finish()
}

fn encode_layout_report_output(report: &LayoutReport) -> Vec<u8> {
    let mut json = String::with_capacity(256);
    let _ = write!(json, "{{\"pass\":{},\"issues\":[", report.pass);
    for (i, issue) in report.issues.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        json.push_str("{\"code\":");
        push_json_str(&mut json, issue.code.as_str());
        json.push_str(",\"severity\":");
        push_json_str(&mut json, issue.severity.as_str());
        json.push_str(",\"detail\":");
        let detail = issue.detail_json.trim();
        if detail.is_empty() {
            json.push_str("{}");
        } else {
            json.push_str(detail);
        }
        json.push('}');
    }
    json.push_str("]}");
    json.into_bytes()
}

// ---- Runners ------------------------------------------------------------------------------

fn run_blend_surfaces(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let options = decode_blend_options(&mut r, "blend_surfaces")?;
    let a = decode_surface(&mut r).ok_or_else(|| malformed("surfaceA"))?;
    let b = decode_surface(&mut r).ok_or_else(|| malformed("surfaceB"))?;
    match blend_surfaces(&a, &b, &options) {
        Ok(res) => Ok((0, encode_blend_result(&res))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_resolve_blends(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let patch_count = r.u32().ok_or_else(|| malformed("resolve_blends"))? as usize;
    let blend_count = r.u32().ok_or_else(|| malformed("resolve_blends"))? as usize;
    let corner_count = r.u32().ok_or_else(|| malformed("resolve_blends"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("resolve_blends"))?;

    if r.remaining() < patch_count.saturating_mul(48) {
        return Err(malformed("resolve_blends"));
    }
    let mut patches = Vec::with_capacity(patch_count);
    for _ in 0..patch_count {
        patches.push(decode_surface_patch(&mut r, "patches")?);
    }

    if r.remaining() < blend_count.saturating_mul(56) {
        return Err(malformed("resolve_blends"));
    }
    let mut blends = Vec::with_capacity(blend_count);
    for _ in 0..blend_count {
        blends.push(decode_surface_blend(&mut r, "blends")?);
    }

    if r.remaining() < corner_count.saturating_mul(24) {
        return Err(malformed("resolve_blends"));
    }
    let mut corners = Vec::with_capacity(corner_count);
    for _ in 0..corner_count {
        corners.push(decode_surface_corner(&mut r, "corners")?);
    }

    match resolve_blends(&patches, &blends, &corners) {
        Ok(res) => Ok((0, encode_resolve_blends_output(&res))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_resolve_layout(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let spec = decode_layout_spec(&mut r, "resolve_layout")?;
    match resolve_layout(&spec) {
        Ok(resolved) => Ok((0, encode_resolved_layout_output(&resolved))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_build_layout(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let layout = decode_resolved_layout(&mut r, "build_layout")?;
    match build_layout(&layout) {
        Ok(built) => Ok((0, encode_build_layout_output(&built))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_layout_patches(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let built_count = r.u32().ok_or_else(|| malformed("layout_patches"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("layout_patches"))?;
    let layout = decode_resolved_layout(&mut r, "layout_patches")?;
    let built = decode_named_surface_map(&mut r, built_count, "built")?;
    let patches = layout_patches(&layout, &built);
    Ok((0, encode_layout_patches_output(&patches)))
}

fn run_check_layout(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let opt_flags = r.u32().ok_or_else(|| malformed("check_layout"))?;
    let state_flags = r.u32().ok_or_else(|| malformed("check_layout"))?;
    let line_count = r.u32().ok_or_else(|| malformed("check_layout"))? as usize;
    let built_count = r.u32().ok_or_else(|| malformed("check_layout"))? as usize;
    let fit_count = r.u32().ok_or_else(|| malformed("check_layout"))? as usize;
    let corner_count = r.u32().ok_or_else(|| malformed("check_layout"))? as usize;

    let position_val = r.f64().ok_or_else(|| malformed("check_layout"))?;
    let angle_val = r.f64().ok_or_else(|| malformed("check_layout"))?;
    let curvature_val = r.f64().ok_or_else(|| malformed("check_layout"))?;
    let transition_curvature_val = r.f64().ok_or_else(|| malformed("check_layout"))?;
    let rate_val = r.f64().ok_or_else(|| malformed("check_layout"))?;
    let feature_tolerance_val = r.f64().ok_or_else(|| malformed("check_layout"))?;
    let fit_tolerance_val = r.f64().ok_or_else(|| malformed("check_layout"))?;
    let highlight_parallel_val = r.f64().ok_or_else(|| malformed("check_layout"))?;
    let highlight_across_val = r.f64().ok_or_else(|| malformed("check_layout"))?;
    let corner_angle_val = r.f64().ok_or_else(|| malformed("check_layout"))?;
    let short_side_val = r.f64().ok_or_else(|| malformed("check_layout"))?;

    let layout = decode_resolved_layout(&mut r, "check_layout")?;

    if r.remaining() < line_count.saturating_mul(32) {
        return Err(malformed("lines"));
    }
    let mut lines = Vec::with_capacity(line_count);
    for _ in 0..line_count {
        lines.push(decode_feature_line(&mut r)?);
    }

    let built = if (state_flags & LSTATE_HAS_BUILT) != 0 {
        Some(decode_named_surface_map(&mut r, built_count, "state.built")?)
    } else {
        None
    };

    let fits = if (state_flags & LSTATE_HAS_FITS) != 0 {
        if r.remaining() < fit_count.saturating_mul(40) {
            return Err(malformed("state.fits"));
        }
        let mut map = BTreeMap::new();
        for _ in 0..fit_count {
            let f_flags = r.u32().ok_or_else(|| malformed("state.fits"))?;
            let _fpad = r.u32().ok_or_else(|| malformed("state.fits"))?;
            let rms = r.f64().ok_or_else(|| malformed("state.fits"))?;
            let max = r.f64().ok_or_else(|| malformed("state.fits"))?;
            let max_error_val = r.f64().ok_or_else(|| malformed("state.fits"))?;
            let id = r.utf8_str().ok_or_else(|| malformed("state.fits"))?;
            map.insert(
                id,
                LayoutFit {
                    rms,
                    max,
                    converged: (f_flags & LFIT_RES_CONVERGED) != 0,
                    max_error: ((f_flags & LFIT_RES_HAS_MAX_ERROR) != 0).then_some(max_error_val),
                },
            );
        }
        Some(map)
    } else {
        None
    };

    let corners = if (state_flags & LSTATE_HAS_CORNERS) != 0 {
        if r.remaining() < corner_count.saturating_mul(16) {
            return Err(malformed("state.corners"));
        }
        let mut map = BTreeMap::new();
        for _ in 0..corner_count {
            let quad_count = r.u32().ok_or_else(|| malformed("state.corners"))? as usize;
            let _cpad = r.u32().ok_or_else(|| malformed("state.corners"))?;
            let name = r.utf8_str().ok_or_else(|| malformed("state.corners"))?;
            if r.remaining() < quad_count.saturating_mul(32) {
                return Err(malformed("state.corners"));
            }
            let mut quads = Vec::with_capacity(quad_count);
            for _ in 0..quad_count {
                quads.push(decode_surface(&mut r).ok_or_else(|| malformed("state.corners"))?);
            }
            map.insert(name, quads);
        }
        Some(map)
    } else {
        None
    };

    let has_hl_parallel = (opt_flags & LCHECK_FLAG_HIGHLIGHT_PARALLEL) != 0;
    let has_hl_across = (opt_flags & LCHECK_FLAG_HIGHLIGHT_ACROSS) != 0;
    let highlight = if has_hl_parallel || has_hl_across {
        Some(LayoutHighlightOptions {
            parallel: has_hl_parallel.then_some(highlight_parallel_val),
            across: has_hl_across.then_some(highlight_across_val),
        })
    } else {
        None
    };

    let options = LayoutCheckOptions {
        position: ((opt_flags & LCHECK_FLAG_POSITION) != 0).then_some(position_val),
        angle: ((opt_flags & LCHECK_FLAG_ANGLE) != 0).then_some(angle_val),
        curvature: ((opt_flags & LCHECK_FLAG_CURVATURE) != 0).then_some(curvature_val),
        transition_curvature: ((opt_flags & LCHECK_FLAG_TRANSITION_CURVATURE) != 0)
            .then_some(transition_curvature_val),
        rate: ((opt_flags & LCHECK_FLAG_RATE) != 0).then_some(rate_val),
        feature_tolerance: ((opt_flags & LCHECK_FLAG_FEATURE_TOLERANCE) != 0)
            .then_some(feature_tolerance_val),
        fit_tolerance: ((opt_flags & LCHECK_FLAG_FIT_TOLERANCE) != 0).then_some(fit_tolerance_val),
        highlight,
        corner_angle: ((opt_flags & LCHECK_FLAG_CORNER_ANGLE) != 0).then_some(corner_angle_val),
        short_side: ((opt_flags & LCHECK_FLAG_SHORT_SIDE) != 0).then_some(short_side_val),
    };

    let state = LayoutState {
        built,
        fits,
        corners,
    };

    let report = check_layout(&layout, &lines, &options, &state);
    Ok((0, encode_layout_report_output(&report)))
}

// ---- Scalar C-ABI Exports -----------------------------------------------------------------

/// Rolling-ball G1/G2 surface blend between two NURBS surfaces sharing a side.
/// Returns `0` with compact binary `BlendResult` in `rt.last_blob`, `1` with `BevelError` JSON,
/// or `-1` on kernel/FFI error.
#[no_mangle]
pub extern "C" fn mk_ff_bl_blend_surfaces(payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_blend_surfaces(raw))
}

/// Apply setback corners and rolling-ball blends to a list of `SurfacePatch` values.
/// Returns `0` with `[u32 patchCount, u32 jsonLen, surfaces..., metaJson]` in `rt.last_blob`,
/// `1` with `BevelError` JSON, or `-1` on kernel/FFI error.
#[no_mangle]
pub extern "C" fn mk_ff_bl_resolve_blends(payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_resolve_blends(raw))
}

/// Dispatch patch layout operations:
/// - `0`: `resolve_layout`
/// - `1`: `build_layout`
/// - `2`: `layout_patches`
/// - `3`: `check_layout`
#[no_mangle]
pub extern "C" fn mk_ff_bl_layout_op(op_id: u32, payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(match op_id {
        LAYOUT_OP_RESOLVE => run_resolve_layout(raw),
        LAYOUT_OP_BUILD => run_build_layout(raw),
        LAYOUT_OP_PATCHES => run_layout_patches(raw),
        LAYOUT_OP_CHECK => run_check_layout(raw),
        _ => Err(KernelError::invalid_value(
            "op_id",
            "expected 0 (resolve), 1 (build), 2 (patches), or 3 (check)",
        )),
    })
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn write_utf8_str(w: &mut BinWriter, s: &str) {
        let bytes = s.as_bytes();
        w.push_u32(bytes.len() as u32);
        w.push_bytes(bytes);
        let rem = (4 + bytes.len()) & 7;
        if rem != 0 {
            for _ in 0..(8 - rem) {
                w.buf.push(0);
            }
        }
    }

    fn write_curve_test(w: &mut BinWriter, c: &NurbsCurve) {
        let mut flags = 0u32;
        if c.weights.is_some() {
            flags |= CURVE_FLAG_HAS_WEIGHTS;
        }
        w.push_u32(c.degree as u32);
        w.push_u32(c.points.len() as u32);
        w.push_u32(c.knots.len() as u32);
        w.push_u32(flags);
        for &p in &c.points {
            w.push_p3(p);
        }
        if let Some(ws) = &c.weights {
            w.push_f64_slice(ws);
        }
        w.push_f64_slice(&c.knots);
    }

    fn plane_surface(origin: P3, du: P3, dv: P3) -> NurbsSurface {
        let mut points = Vec::with_capacity(16);
        for i in 0..4 {
            let u = (i as f64) / 3.0;
            for j in 0..4 {
                let v = (j as f64) / 3.0;
                points.push([
                    origin[0] + du[0] * u + dv[0] * v,
                    origin[1] + du[1] * u + dv[1] * v,
                    origin[2] + du[2] * u + dv[2] * v,
                ]);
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

    fn encode_blend_opts_test(w: &mut BinWriter, radius: f64, continuity: Option<u32>) {
        let mut flags = 0u32;
        if continuity.is_some() {
            flags |= BLEND_FLAG_HAS_CONTINUITY;
        }
        w.push_u32(flags);
        w.push_u32(continuity.unwrap_or(0));
        w.push_u32(0);
        w.push_u32(0);
        w.push_u32(0);
        w.push_u32(0);
        w.push_u32(0);
        w.push_u32(0);
        w.push_f64(radius);
        w.push_f64(0.0);
    }

    fn encode_simple_surface_patch(w: &mut BinWriter, name: &str, s: &NurbsSurface) {
        w.push_u32(PATCH_FLAG_HAS_NAME);
        w.push_u32(0); // trims
        w.push_u32(0); // imprints
        w.push_u32(0); // pad
        write_surface(w, s);
        write_utf8_str(w, name);
    }

    fn encode_surface_blend_test(
        w: &mut BinWriter,
        a: &str,
        b: &str,
        name: Option<&str>,
        radius: f64,
    ) {
        let flags = if name.is_some() {
            SURFACE_BLEND_FLAG_HAS_NAME
        } else {
            0
        };
        w.push_u32(flags);
        w.push_u32(0);
        write_utf8_str(w, a);
        write_utf8_str(w, b);
        if let Some(n) = name {
            write_utf8_str(w, n);
        }
        encode_blend_opts_test(w, radius, None);
    }

    fn encode_two_patch_layout_spec(with_fit_second: bool) -> Vec<u8> {
        let p0 = plane_surface([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]);
        let p1 = plane_surface([1.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]);

        let mut w = BinWriter::with_capacity(2048);
        w.push_u32(LSPEC_FLAG_HAS_NAME);
        w.push_u32(2); // patches
        w.push_u32(1); // feature lines
        w.push_u32(0); // blends
        w.push_u32(0); // corners
        w.push_u32(0);
        write_utf8_str(&mut w, "hood");

        // Patch 0: P0 (primary, surface, side u1 -> P1:u0 G2, side v0 -> feature "ridge")
        let flags0 = LPATCH_FLAG_HAS_DEGREE
            | LPATCH_FLAG_HAS_NET
            | LPATCH_FLAG_HAS_SURFACE
            | LPATCH_FLAG_SIDE_U1
            | LPATCH_FLAG_SIDE_V0;
        w.push_u32(flags0);
        w.push_u32(0); // Primary
        w.push_u32(3);
        w.push_u32(3);
        w.push_u32(4);
        w.push_u32(4);
        w.push_u32(0);
        w.push_u32(0);
        write_utf8_str(&mut w, "P0");
        write_surface(&mut w, &p0);
        // side u1 -> To P1:u0 G2
        w.push_u32(LAYOUT_SIDE_TO);
        w.push_u32(2); // G2
        w.push_u32(1); // 1 target
        w.push_u32(0);
        w.push_u32(0); // U0
        w.push_u32(0);
        write_utf8_str(&mut w, "P1");
        // side v0 -> Feature "ridge"
        w.push_u32(LAYOUT_SIDE_FEATURE);
        w.push_u32(0);
        w.push_u32(0);
        w.push_u32(0);
        write_utf8_str(&mut w, "ridge");

        // Patch 1: P1 (secondary, surface or fit)
        let mut flags1 = LPATCH_FLAG_HAS_DEGREE | LPATCH_FLAG_HAS_NET | LPATCH_FLAG_SIDE_V0;
        if with_fit_second {
            flags1 |= LPATCH_FLAG_HAS_FIT;
        } else {
            flags1 |= LPATCH_FLAG_HAS_SURFACE;
        }
        w.push_u32(flags1);
        w.push_u32(1); // Secondary
        w.push_u32(3);
        w.push_u32(3);
        w.push_u32(4);
        w.push_u32(4);
        w.push_u32(0);
        w.push_u32(0);
        write_utf8_str(&mut w, "P1");
        if with_fit_second {
            // 5x5 grid matching p1
            w.push_u32(LFIT_FLAG_HAS_MAX_ERROR);
            w.push_u32(0);
            w.push_u32(0);
            w.push_u32(0);
            w.push_u32(5); // n_rows
            w.push_u32(5); // n_cols
            w.push_u32(0);
            w.push_u32(0);
            w.push_f64(1e-3);
            w.push_f64(0.0);
            w.push_f64(0.0);
            w.push_f64(0.0);
            for i in 0..5 {
                let u = (i as f64) / 4.0;
                for j in 0..5 {
                    let v = (j as f64) / 4.0;
                    w.push_p3([1.0 + u, 0.0, v]);
                }
            }
        } else {
            write_surface(&mut w, &p1);
        }
        // side v0 -> Feature "ridge"
        w.push_u32(LAYOUT_SIDE_FEATURE);
        w.push_u32(0);
        w.push_u32(0);
        w.push_u32(0);
        write_utf8_str(&mut w, "ridge");

        // feature_lines
        write_utf8_str(&mut w, "ridge");
        w.finish()
    }

    fn encode_resolved_two_patch_layout(with_fit_second: bool) -> Vec<u8> {
        let spec_bytes = encode_two_patch_layout_spec(with_fit_second);
        let mut w = BinWriter::with_capacity(spec_bytes.len() + 128);
        w.push_u32(1); // 1 edge
        w.push_u32(0);
        write_utf8_str(&mut w, "hood");
        w.push_bytes(&spec_bytes);
        // Edge: P0:u1 -> P1:u0 G2, partial = false
        w.push_u32(1); // U1
        w.push_u32(0); // U0
        w.push_u32(2); // G2
        w.push_u32(0); // partial = false
        write_utf8_str(&mut w, "P0");
        write_utf8_str(&mut w, "P1");
        w.finish()
    }

    #[test]
    fn blend_surfaces_roundtrip_and_domain_error() {
        let a = plane_surface([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]);
        let b = plane_surface([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]);

        let mut w = BinWriter::with_capacity(1024);
        encode_blend_opts_test(&mut w, 0.1, Some(0)); // G1, r=0.1
        write_surface(&mut w, &a);
        write_surface(&mut w, &b);
        let payload = w.finish();

        let (status, blob) = run_blend_surfaces(&payload).expect("blend_surfaces should succeed");
        assert_eq!(status, 0);
        let mut r = BinReader::new(&blob);
        let side_a = decode_side(r.u32().unwrap()).unwrap();
        let side_b = decode_side(r.u32().unwrap()).unwrap();
        let trim_a_len = r.u32().unwrap() as usize;
        let trim_b_len = r.u32().unwrap() as usize;
        let setback_min = r.f64().unwrap();
        let setback_max = r.f64().unwrap();
        let gap = r.f64().unwrap();
        let trim_a = r.p2_vec(trim_a_len).unwrap();
        let trim_b = r.p2_vec(trim_b_len).unwrap();
        let blend = decode_surface(&mut r).unwrap();

        assert_eq!(side_a, PatchSide::V0);
        assert_eq!(side_b, PatchSide::V0);
        assert!(trim_a.len() >= 4 && trim_b.len() >= 4);
        assert!((setback_min - 0.1).abs() < 1e-4);
        assert!((setback_max - 0.1).abs() < 1e-4);
        assert!(gap < 1e-5);
        assert_eq!(blend.degree_u, 3);
        assert_eq!(blend.degree_v, 3);

        // Domain error: negative radius -> status 1 with BevelError JSON
        let mut w_err = BinWriter::with_capacity(1024);
        encode_blend_opts_test(&mut w_err, -0.05, None);
        write_surface(&mut w_err, &a);
        write_surface(&mut w_err, &b);
        let (err_status, err_blob) = run_blend_surfaces(&w_err.finish()).unwrap();
        assert_eq!(err_status, 1);
        let err_json = std::str::from_utf8(&err_blob).unwrap();
        assert!(err_json.contains("model-invalid-argument"));
    }

    #[test]
    fn resolve_blends_roundtrip_standalone_and_corner() {
        let xy = plane_surface([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]);
        let xz = plane_surface([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]);
        let yz = plane_surface([0.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]);

        // Standalone blend between xy and xz
        let mut w = BinWriter::with_capacity(2048);
        w.push_u32(2); // patches
        w.push_u32(1); // blends
        w.push_u32(0); // corners
        w.push_u32(0);
        encode_simple_surface_patch(&mut w, "xy", &xy);
        encode_simple_surface_patch(&mut w, "xz", &xz);
        encode_surface_blend_test(&mut w, "xy", "xz", Some("b0"), 0.1);
        let (status, blob) = run_resolve_blends(&w.finish()).unwrap();
        assert_eq!(status, 0);
        let mut r = BinReader::new(&blob);
        let patch_count = r.u32().unwrap() as usize;
        let json_len = r.u32().unwrap() as usize;
        assert_eq!(patch_count, 3);
        for _ in 0..patch_count {
            let _s = decode_surface(&mut r).unwrap();
        }
        let meta = std::str::from_utf8(r.take(json_len).unwrap()).unwrap();
        assert!(meta.contains("\"b0\""));
        assert!(meta.contains("\"between\":[\"xy\",\"xz\"]"));

        // 3-way setback corner on cube corner (xy, xz, yz)
        let mut wc = BinWriter::with_capacity(4096);
        wc.push_u32(3); // patches
        wc.push_u32(3); // blends
        wc.push_u32(1); // corners
        wc.push_u32(0);
        encode_simple_surface_patch(&mut wc, "xy", &xy);
        encode_simple_surface_patch(&mut wc, "xz", &xz);
        encode_simple_surface_patch(&mut wc, "yz", &yz);
        encode_surface_blend_test(&mut wc, "xy", "xz", Some("b0"), 0.08);
        encode_surface_blend_test(&mut wc, "xz", "yz", Some("b1"), 0.08);
        encode_surface_blend_test(&mut wc, "yz", "xy", Some("b2"), 0.08);
        // SurfaceCorner
        wc.push_u32(CORNER_FLAG_HAS_CONTINUITY | CORNER_FLAG_HAS_NAME);
        wc.push_u32(0); // G1
        wc.push_u32(3); // 3 blends
        wc.push_u32(0);
        wc.push_f64(0.12); // setback
        write_utf8_str(&mut wc, "b0");
        write_utf8_str(&mut wc, "b1");
        write_utf8_str(&mut wc, "b2");
        write_utf8_str(&mut wc, "c0");

        let (c_status, c_blob) = run_resolve_blends(&wc.finish()).unwrap();
        assert_eq!(c_status, 0);
        let mut rc = BinReader::new(&c_blob);
        let c_patch_count = rc.u32().unwrap() as usize;
        let c_json_len = rc.u32().unwrap() as usize;
        // 3 faces + 3 blends + 3 corner quads = 9 patches
        assert_eq!(c_patch_count, 9);
        for _ in 0..c_patch_count {
            let _s = decode_surface(&mut rc).unwrap();
        }
        let c_meta = std::str::from_utf8(rc.take(c_json_len).unwrap()).unwrap();
        assert!(c_meta.contains("\"corner\":\"c0\""));
        assert!(c_meta.contains("\"c0-0\""));
    }

    #[test]
    fn layout_ops_full_roundtrip() {
        // 1. resolve_layout
        let spec_bytes = encode_two_patch_layout_spec(true);
        let (r_status, r_blob) = run_resolve_layout(&spec_bytes).unwrap();
        assert_eq!(r_status, 0);
        let r_json = std::str::from_utf8(&r_blob).unwrap();
        assert!(r_json.contains("\"name\":\"hood\""));
        assert!(r_json.contains("\"sideA\":\"u1\""));
        assert!(r_json.contains("\"sideB\":\"u0\""));

        // 2. build_layout (with point-grid fit on P1)
        let resolved_bytes = encode_resolved_two_patch_layout(true);
        let (b_status, b_blob) = run_build_layout(&resolved_bytes).unwrap();
        assert_eq!(b_status, 0);
        let mut rb = BinReader::new(&b_blob);
        let surf_count = rb.u32().unwrap() as usize;
        let json_len = rb.u32().unwrap() as usize;
        assert_eq!(surf_count, 2);
        let s_p0 = decode_surface(&mut rb).unwrap();
        let s_p1 = decode_surface(&mut rb).unwrap();
        let b_json = std::str::from_utf8(rb.take(json_len).unwrap()).unwrap();
        assert!(b_json.contains("\"P0\""));
        assert!(b_json.contains("\"P1\""));
        assert!(b_json.contains("\"converged\":true"));

        // 3. layout_patches
        let mut wp = BinWriter::with_capacity(resolved_bytes.len() + 2048);
        wp.push_u32(2);
        wp.push_u32(0);
        wp.push_bytes(&resolved_bytes);
        write_utf8_str(&mut wp, "P0");
        write_surface(&mut wp, &s_p0);
        write_utf8_str(&mut wp, "P1");
        write_surface(&mut wp, &s_p1);
        let (p_status, p_blob) = run_layout_patches(&wp.finish()).unwrap();
        assert_eq!(p_status, 0);
        let mut rp = BinReader::new(&p_blob);
        let out_patches = rp.u32().unwrap() as usize;
        let p_json_len = rp.u32().unwrap() as usize;
        assert_eq!(out_patches, 2);
        let _ = decode_surface(&mut rp).unwrap();
        let _ = decode_surface(&mut rp).unwrap();
        let p_json = std::str::from_utf8(rp.take(p_json_len).unwrap()).unwrap();
        assert!(p_json.contains("\"name\":\"P0\""));
        assert!(p_json.contains("\"name\":\"P1\""));

        // 4. check_layout (built with feature line "ridge")
        let ridge_curve = NurbsCurve {
            degree: 1,
            points: vec![[0.0, 0.0, 0.0], [2.0, 0.0, 0.0]],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };
        let mut wchk = BinWriter::with_capacity(4096);
        wchk.push_u32(LCHECK_FLAG_FEATURE_TOLERANCE);
        wchk.push_u32(LSTATE_HAS_BUILT | LSTATE_HAS_FITS);
        wchk.push_u32(1); // 1 feature line
        wchk.push_u32(2); // 2 built surfaces
        wchk.push_u32(1); // 1 fit
        wchk.push_u32(0); // 0 corners
        wchk.push_f64(0.0); // position
        wchk.push_f64(0.0); // angle
        wchk.push_f64(0.0); // curvature
        wchk.push_f64(0.0); // transition_curvature
        wchk.push_f64(0.0); // rate
        wchk.push_f64(1e-3); // feature_tolerance
        wchk.push_f64(0.0); // fit_tolerance
        wchk.push_f64(0.0); // highlight_parallel
        wchk.push_f64(0.0); // highlight_across
        wchk.push_f64(0.0); // corner_angle
        wchk.push_f64(0.0); // short_side
        wchk.push_bytes(&resolved_bytes);
        // feature line "ridge"
        wchk.push_u32(0);
        wchk.push_u32(0);
        wchk.push_u32(0);
        wchk.push_u32(0);
        write_utf8_str(&mut wchk, "ridge");
        write_curve_test(&mut wchk, &ridge_curve);
        // built surfaces
        write_utf8_str(&mut wchk, "P0");
        write_surface(&mut wchk, &s_p0);
        write_utf8_str(&mut wchk, "P1");
        write_surface(&mut wchk, &s_p1);
        // fits
        wchk.push_u32(LFIT_RES_CONVERGED | LFIT_RES_HAS_MAX_ERROR);
        wchk.push_u32(0);
        wchk.push_f64(0.0);
        wchk.push_f64(0.0);
        wchk.push_f64(1e-3);
        write_utf8_str(&mut wchk, "P1");

        let (chk_status, chk_blob) = run_check_layout(&wchk.finish()).unwrap();
        assert_eq!(chk_status, 0);
        let chk_json = std::str::from_utf8(&chk_blob).unwrap();
        assert!(chk_json.contains("\"pass\":true"), "unexpected report: {chk_json}");
        assert!(chk_json.contains("\"issues\":[]"));
    }

    #[test]
    fn blend_surfaces_variable_radius_and_g2_roundtrip() {
        let a = plane_surface([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]);
        let b = plane_surface([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]);

        // Variable radius with run-out at t=0 and G2 continuity
        let stations: Vec<[f64; 2]> = vec![[0.0, 0.0], [0.4, 0.12], [1.0, 0.12]];
        let mut w = BinWriter::with_capacity(1024);
        w.push_u32(
            BLEND_FLAG_RADIUS_VARIABLE
                | BLEND_FLAG_HAS_CONTINUITY
                | BLEND_FLAG_HAS_SIDES
                | BLEND_FLAG_HAS_TOLERANCE,
        );
        w.push_u32(1); // G2
        w.push_u32(2); // V0
        w.push_u32(2); // V0
        w.push_u32(0);
        w.push_u32(0);
        w.push_u32(stations.len() as u32);
        w.push_u32(0);
        w.push_f64(0.0);
        w.push_f64(1e-5);
        for &st in &stations {
            w.push_p2(st);
        }
        write_surface(&mut w, &a);
        write_surface(&mut w, &b);

        let (status, blob) = run_blend_surfaces(&w.finish()).unwrap();
        assert_eq!(status, 0);
        let mut r = BinReader::new(&blob);
        let _sa = r.u32().unwrap();
        let _sb = r.u32().unwrap();
        let trim_a_len = r.u32().unwrap() as usize;
        let trim_b_len = r.u32().unwrap() as usize;
        let setback_min = r.f64().unwrap();
        let setback_max = r.f64().unwrap();
        let _gap = r.f64().unwrap();
        let _ta = r.p2_vec(trim_a_len).unwrap();
        let _tb = r.p2_vec(trim_b_len).unwrap();
        let blend = decode_surface(&mut r).unwrap();

        assert_eq!(setback_min, 0.0);
        assert!((setback_max - 0.12).abs() < 1e-3);
        assert_eq!(blend.degree_v, 5); // G2 quintic section
    }

    #[test]
    fn check_layout_unbuilt_and_c_abi_entrypoint() {
        let resolved_bytes = encode_resolved_two_patch_layout(false);
        let mut wchk = BinWriter::with_capacity(resolved_bytes.len() + 128);
        wchk.push_u32(0); // default options
        wchk.push_u32(0); // no built state -> layout-unbuilt
        wchk.push_u32(0); // lines
        wchk.push_u32(0); // built
        wchk.push_u32(0); // fits
        wchk.push_u32(0); // corners
        for _ in 0..11 {
            wchk.push_f64(0.0);
        }
        wchk.push_bytes(&resolved_bytes);
        let payload = wchk.finish();

        // Exercise finish_status + RT.last_blob path cleanly on both 32-bit and 64-bit hosts
        let status = finish_status(run_check_layout(&payload));
        assert_eq!(status, 0);
        let json = crate::RT.with(|rt| {
            let rt = rt.borrow();
            std::str::from_utf8(&rt.last_blob).unwrap().to_string()
        });
        assert!(json.contains("\"pass\":false"));
        assert!(json.contains("layout-unbuilt"));
    }

    #[test]
    fn layout_op_rejects_unknown_op_and_malformed_payload() {
        let status = mk_ff_bl_layout_op(99, 0, 0);
        assert_eq!(status, -1);
        let err_res = run_blend_surfaces(&[1, 2, 3]);
        assert!(err_res.is_err());
    }
}
