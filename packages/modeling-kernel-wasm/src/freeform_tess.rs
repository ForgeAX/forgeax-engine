//! Scalar C-ABI WASM exports for Phase 4 Freeform NURBS tessellation (`append_surface`)
//! and shut-line splitting (`split_along`).
//!
//! Status convention for `-> i32` exports (matching `nurbs.rs`, `brep_quad.rs`, and `freeform_eval.rs`):
//! - `0`: succeeded (`rt.last_blob` holds the compact little-endian output payload)
//! - `1`: domain/validation error (`rt.last_blob` holds structured `BevelError` JSON)
//! - `< 0`: kernel/FFI error (`rt.last_error_*` holds `KernelError`)

use std::fmt::Write as _;

use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::freeform::seams::{DeclaredSeam, SeamReportEntry};
use forgeax_modeling_kernel::freeform::tessellate::{
    append_surface, split_along, AppendSurfaceResult, NonPlanarMode, SplitAlongOptions,
    SplitAlongResult, SurfaceDiagnostic, SurfaceOptions, SurfaceSpacing,
};
use forgeax_modeling_kernel::freeform::types::{
    BevelError, DomainRegion, DomainRegionKind, NurbsCurve, NurbsSurface, OrthoView,
    PatchInflections, PatchSide, PatchSupport, PatchTransition, Point2, Region2, Shape2, SplitCut,
    SurfaceDirection, SurfaceImprint, SurfacePatch, SurfaceSeam, TransitionContinuity,
    TransitionKind, P3,
};
use forgeax_modeling_kernel::mesh::EditMesh;
use forgeax_modeling_kernel::ops::primitives::Attribution;
use forgeax_modeling_kernel::uv::fxem::{decode_fxem_lenient, encode_fxem_dense, FxemNames};

use crate::kernel_status;

// ---- Wire Constants (matched with packages/modeling-kernel/src/freeform-tess.ts) ----------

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

const APPEND_FLAG_HAS_CHORD: u32 = 1 << 0;
const APPEND_FLAG_HAS_ANGLE: u32 = 1 << 1;
const APPEND_FLAG_HAS_MAX_SEGMENTS: u32 = 1 << 2;
const APPEND_FLAG_HAS_WELD: u32 = 1 << 3;
const APPEND_FLAG_HAS_SNAP: u32 = 1 << 4;
const APPEND_FLAG_HAS_SEW: u32 = 1 << 5;
const APPEND_FLAG_NON_PLANAR_KEEP: u32 = 1 << 6;
const APPEND_FLAG_SPACING_EVEN: u32 = 1 << 7;
const APPEND_FLAG_HAS_TRIM_RING: u32 = 1 << 8;
const APPEND_FLAG_HAS_NAMES: u32 = 1 << 9;
const APPEND_FLAG_REMOVE_SLIVERS: u32 = 1 << 10;

const SPLIT_CUT_ISO: u32 = 0;
const SPLIT_CUT_CURVE: u32 = 1;
const SPLIT_FLAG_HAS_RING: u32 = 1 << 0;
const SPLIT_FLAG_HAS_CURVE_TOLERANCE: u32 = 1 << 1;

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

fn push_json_p3(out: &mut String, p: P3) {
    out.push('[');
    push_json_f64(out, p[0]);
    out.push(',');
    push_json_f64(out, p[1]);
    out.push(',');
    push_json_f64(out, p[2]);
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

    fn i32(&mut self) -> Option<i32> {
        let b = self.take(4)?;
        Some(i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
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

// ---- Enum & Domain Packet Decoders --------------------------------------------------------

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
            "transition.continuity",
            "expected 0 (G1) or 1 (G2)",
        )),
    }
}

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

    let inflections = if (flags & PATCH_FLAG_HAS_INFLECTIONS) != 0 {
        let u_val = r.u32().ok_or_else(|| malformed(field))? as usize;
        let v_val = r.u32().ok_or_else(|| malformed(field))? as usize;
        Some(PatchInflections {
            u: ((flags & PATCH_FLAG_INFLECTIONS_U) != 0).then_some(u_val),
            v: ((flags & PATCH_FLAG_INFLECTIONS_V) != 0).then_some(v_val),
        })
    } else {
        None
    };

    let transition = if (flags & PATCH_FLAG_HAS_TRANSITION) != 0 {
        let kind_tag = r.u32().ok_or_else(|| malformed(field))?;
        let cont_tag = r.u32().ok_or_else(|| malformed(field))?;
        let gap_val = r.f64().ok_or_else(|| malformed(field))?;
        Some(PatchTransition {
            kind: decode_transition_kind(kind_tag)?,
            continuity: decode_transition_continuity(cont_tag)?,
            gap: ((flags & PATCH_FLAG_TRANSITION_GAP) != 0).then_some(gap_val),
        })
    } else {
        None
    };

    let support = if (flags & PATCH_FLAG_HAS_SUPPORT) != 0 {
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

// ---- JSON Serializers for AppendSurfaceResult & SplitAlongResult --------------------------

fn push_diagnostic_json(out: &mut String, diag: &SurfaceDiagnostic) {
    out.push_str("{\"severity\":");
    push_json_str(out, diag.severity.as_str());
    out.push_str(",\"message\":");
    push_json_str(out, &diag.message);
    out.push_str(",\"detail\":");
    let detail = diag.detail_json.trim();
    if detail.is_empty() {
        out.push_str("{}");
    } else {
        out.push_str(detail);
    }
    out.push('}');
}

fn push_surface_seam_json(out: &mut String, seam: &SurfaceSeam) {
    out.push_str("{\"a\":");
    push_json_str(out, &seam.a);
    out.push_str(",\"sideA\":");
    push_json_str(out, seam.side_a.as_str());
    out.push_str(",\"b\":");
    push_json_str(out, &seam.b);
    out.push_str(",\"sideB\":");
    push_json_str(out, &seam.side_b.as_string());
    out.push_str(",\"gap\":");
    push_json_f64(out, seam.gap);
    out.push_str(",\"weldMove\":");
    push_json_f64(out, seam.weld_move);
    if let Some(at) = seam.weld_at {
        out.push_str(",\"weldAt\":");
        push_json_p3(out, at);
    }
    out.push('}');
}

fn push_seam_report_entry_json(out: &mut String, entry: &SeamReportEntry) {
    let _ = write!(out, "{{\"owner\":{},\"seam\":", entry.owner);
    push_surface_seam_json(out, &entry.seam);
    out.push('}');
}

fn push_json_str_array(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, s) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_json_str(out, s);
    }
    out.push(']');
}

fn push_fxem_names_json(out: &mut String, names: &FxemNames) {
    out.push_str("{\"labels\":");
    push_json_str_array(out, &names.labels);
    out.push_str(",\"materials\":");
    push_json_str_array(out, &names.materials);
    out.push_str(",\"tags\":");
    push_json_str_array(out, &names.tags);
    out.push_str(",\"roles\":");
    push_json_str_array(out, &names.roles);
    let _ = write!(out, ",\"tagWords\":{}}}", names.tag_words);
}

fn format_append_surface_meta_json(
    result: &AppendSurfaceResult,
    names: Option<&FxemNames>,
) -> String {
    let mut json = String::with_capacity(256);
    json.push_str("{\"counts\":{");
    for (i, (role, count)) in result.counts.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        push_json_str(&mut json, role);
        let _ = write!(json, ":{count}");
    }
    json.push_str("},\"diagnostics\":[");
    for (i, diag) in result.diagnostics.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        push_diagnostic_json(&mut json, diag);
    }
    json.push_str("],\"trimLoops\":[");
    for (i, patch_loops) in result.trim_loops.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        json.push('[');
        for (j, loop_pts) in patch_loops.iter().enumerate() {
            if j > 0 {
                json.push(',');
            }
            push_json_ring(&mut json, loop_pts);
        }
        json.push(']');
    }
    json.push_str("],\"seams\":[");
    for (i, entry) in result.seams.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        push_seam_report_entry_json(&mut json, entry);
    }
    json.push(']');
    if let Some(n) = names {
        json.push_str(",\"names\":");
        push_fxem_names_json(&mut json, n);
    }
    json.push('}');
    json
}

fn encode_append_surface_output(mesh: &EditMesh, result: &AppendSurfaceResult) -> Vec<u8> {
    let names = FxemNames::from_mesh(mesh);
    let fxem = encode_fxem_dense(mesh, &names);
    let json = format_append_surface_meta_json(result, None);
    let jb = json.as_bytes();
    let mut w = BinWriter::with_capacity(8 + fxem.len() + jb.len());
    w.push_u32(fxem.len() as u32);
    w.push_u32(jb.len() as u32);
    w.push_bytes(&fxem);
    w.push_bytes(jb);
    w.finish()
}

fn encode_append_surface_mesh_output(mesh: &EditMesh, result: &AppendSurfaceResult) -> Vec<u8> {
    let names = FxemNames::from_mesh(mesh);
    format_append_surface_meta_json(result, Some(&names)).into_bytes()
}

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
        DomainRegionKind::View { view, region: shapes } => {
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

fn encode_split_along_output(res: &SplitAlongResult) -> Vec<u8> {
    let surf_a_len = surface_encoded_bytes(&res.a.surface);
    let surf_b_len = surface_encoded_bytes(&res.b.surface);

    let mut json = String::with_capacity(256);
    json.push_str("{\"deviation\":");
    push_json_f64(&mut json, res.deviation);
    json.push_str(",\"a\":");
    push_patch_meta_json(&mut json, &res.a);
    json.push_str(",\"b\":");
    push_patch_meta_json(&mut json, &res.b);
    json.push('}');
    let jb = json.as_bytes();

    let mut w = BinWriter::with_capacity(16 + surf_a_len + surf_b_len + jb.len());
    w.push_u32(surf_a_len as u32);
    w.push_u32(surf_b_len as u32);
    w.push_u32(jb.len() as u32);
    w.push_u32(0);
    write_surface(&mut w, &res.a.surface);
    write_surface(&mut w, &res.b.surface);
    w.push_bytes(jb);
    w.finish()
}

// ---- 1. mk_ff_tess_append_surface ---------------------------------------------------------

fn decode_append_surface_payload(bytes: &[u8]) -> Result<(&[u8], SurfaceOptions), KernelError> {
    let mut r = BinReader::new(bytes);
    let flags = r.u32().ok_or_else(|| malformed("append_surface"))?;
    let patch_count = r.u32().ok_or_else(|| malformed("append_surface"))? as usize;
    let max_segments_val = r.u32().ok_or_else(|| malformed("append_surface"))? as usize;
    let declared_count = r.u32().ok_or_else(|| malformed("append_surface"))? as usize;
    let attr_label = r.i32().ok_or_else(|| malformed("append_surface"))?;
    let attr_material = r.i32().ok_or_else(|| malformed("append_surface"))?;
    let attr_tag = r.i32().ok_or_else(|| malformed("append_surface"))?;
    let fxem_len = r.u32().ok_or_else(|| malformed("append_surface"))? as usize;

    let chord_val = r.f64().ok_or_else(|| malformed("append_surface"))?;
    let angle_val = r.f64().ok_or_else(|| malformed("append_surface"))?;
    let weld_val = r.f64().ok_or_else(|| malformed("append_surface"))?;
    let snap_val = r.f64().ok_or_else(|| malformed("append_surface"))?;
    let sew_val = r.f64().ok_or_else(|| malformed("append_surface"))?;
    let trim_ring_val = r.f64().ok_or_else(|| malformed("append_surface"))?;
    let tolerance = r.f64().ok_or_else(|| malformed("append_surface"))?;
    let name_count = r.u32().ok_or_else(|| malformed("append_surface"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("append_surface"))?;

    let fxem_bytes = r.take(fxem_len).ok_or_else(|| malformed("append_surface"))?;
    r.align8().ok_or_else(|| malformed("append_surface"))?;

    if r.remaining() < patch_count.saturating_mul(48) {
        return Err(malformed("append_surface"));
    }
    let mut patches = Vec::with_capacity(patch_count);
    for _ in 0..patch_count {
        patches.push(decode_surface_patch(&mut r, "append_surface")?);
    }

    let names = if (flags & APPEND_FLAG_HAS_NAMES) != 0 {
        if r.remaining() < name_count.saturating_mul(8) {
            return Err(malformed("append_surface"));
        }
        let mut out = Vec::with_capacity(name_count);
        for _ in 0..name_count {
            out.push(r.utf8_str().ok_or_else(|| malformed("append_surface"))?);
        }
        Some(out)
    } else {
        None
    };

    if r.remaining() < declared_count.saturating_mul(16) {
        return Err(malformed("append_surface"));
    }
    let mut declared = Vec::with_capacity(declared_count);
    for _ in 0..declared_count {
        let a = r.u32().ok_or_else(|| malformed("append_surface"))? as usize;
        let side_a = decode_side(r.u32().ok_or_else(|| malformed("append_surface"))?)?;
        let b = r.u32().ok_or_else(|| malformed("append_surface"))? as usize;
        let side_b = decode_side(r.u32().ok_or_else(|| malformed("append_surface"))?)?;
        declared.push(DeclaredSeam {
            a,
            side_a,
            b,
            side_b,
        });
    }

    let options = SurfaceOptions {
        patches,
        chord: ((flags & APPEND_FLAG_HAS_CHORD) != 0).then_some(chord_val),
        angle: ((flags & APPEND_FLAG_HAS_ANGLE) != 0).then_some(angle_val),
        max_segments: ((flags & APPEND_FLAG_HAS_MAX_SEGMENTS) != 0).then_some(max_segments_val),
        weld: ((flags & APPEND_FLAG_HAS_WELD) != 0).then_some(weld_val),
        snap: ((flags & APPEND_FLAG_HAS_SNAP) != 0).then_some(snap_val),
        sew: ((flags & APPEND_FLAG_HAS_SEW) != 0).then_some(sew_val),
        non_planar: if (flags & APPEND_FLAG_NON_PLANAR_KEEP) != 0 {
            NonPlanarMode::Keep
        } else {
            NonPlanarMode::Split
        },
        spacing: if (flags & APPEND_FLAG_SPACING_EVEN) != 0 {
            SurfaceSpacing::Even
        } else {
            SurfaceSpacing::Adaptive
        },
        trim_ring: ((flags & APPEND_FLAG_HAS_TRIM_RING) != 0).then_some(trim_ring_val),
        tolerance,
        attribution: Attribution {
            label: attr_label,
            material: attr_material,
            tag: attr_tag,
        },
        names,
        declared,
        remove_slivers: (flags & APPEND_FLAG_REMOVE_SLIVERS) != 0,
    };

    Ok((fxem_bytes, options))
}

fn run_append_surface(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let (fxem_bytes, options) = decode_append_surface_payload(bytes)?;
    let mut mesh = if fxem_bytes.is_empty() {
        EditMesh::new()
    } else {
        match decode_fxem_lenient(fxem_bytes) {
            Ok(m) => m,
            Err(be) => return Ok((1, serialize_bevel_err(&be))),
        }
    };

    match append_surface(&mut mesh, &options) {
        Ok(res) => Ok((0, encode_append_surface_output(&mesh, &res))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

/// Tessellate freeform NURBS patches into an input FXEM v1 mesh (or empty mesh) and emit
/// `[u32 fxemLen, u32 jsonLen] + FXEM v1 bytes + JSON AppendSurfaceResult` in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_ff_tess_append_surface(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_status(run_append_surface(unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

fn run_append_surface_mesh(mesh_handle: u64, bytes: &[u8]) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let (fxem_bytes, options) = decode_append_surface_payload(bytes)?;
        if !fxem_bytes.is_empty() {
            return Err(malformed("append_surface_mesh"));
        }
        let (status, blob) = {
            let mesh = rt.mesh_mut(mesh_handle)?;
            match append_surface(mesh, &options) {
                Ok(res) => (0, encode_append_surface_mesh_output(mesh, &res)),
                Err(be) => (1, serialize_bevel_err(&be)),
            }
        };
        rt.last_blob = blob;
        Ok(status)
    })
}

/// Tessellate freeform NURBS patches directly in-place onto a retained `EditMesh` handle.
///
/// Uses the same binary payload layout as `mk_ff_tess_append_surface` with `fxem_len == 0`.
/// On `0`, `rt.last_blob` holds ONLY the UTF-8 JSON metadata (`counts`, `diagnostics`,
/// `trimLoops`, `seams`, and updated `names` tables). On `1`, `rt.last_blob` holds `BevelError` JSON.
#[no_mangle]
pub extern "C" fn mk_ff_tess_append_surface_mesh(
    mesh_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    run_append_surface_mesh(mesh_handle, unsafe {
        read_bytes(payload_ptr, payload_len)
    })
}

// ---- 2. mk_ff_tess_split_along ------------------------------------------------------------

fn run_split_along(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let cut_kind = r.u32().ok_or_else(|| malformed("split_along"))?;
    let flags = r.u32().ok_or_else(|| malformed("split_along"))?;
    let iso_axis_tag = r.u32().ok_or_else(|| malformed("split_along"))?;
    let _pad = r.u32().ok_or_else(|| malformed("split_along"))?;
    let gap = r.f64().ok_or_else(|| malformed("split_along"))?;
    let ring_val = r.f64().ok_or_else(|| malformed("split_along"))?;
    let cut_scalar = r.f64().ok_or_else(|| malformed("split_along"))?;

    let name_a = r.utf8_str().ok_or_else(|| malformed("split_along"))?;
    let name_b = r.utf8_str().ok_or_else(|| malformed("split_along"))?;
    let patch = decode_surface_patch(&mut r, "split_along")?;

    let cut = match cut_kind {
        SPLIT_CUT_ISO => SplitCut::Iso {
            axis: decode_dir(iso_axis_tag)?,
            t: cut_scalar,
        },
        SPLIT_CUT_CURVE => {
            let curve = decode_curve(&mut r).ok_or_else(|| malformed("split_along"))?;
            let tolerance = ((flags & SPLIT_FLAG_HAS_CURVE_TOLERANCE) != 0).then_some(cut_scalar);
            SplitCut::Curve { curve, tolerance }
        }
        _ => {
            return Err(KernelError::invalid_value(
                "cutKind",
                "expected 0 (iso) or 1 (curve)",
            ));
        }
    };

    let options = SplitAlongOptions {
        gap,
        names: [name_a, name_b],
        ring: ((flags & SPLIT_FLAG_HAS_RING) != 0).then_some(ring_val),
    };

    match split_along(&patch, &cut, &options) {
        Ok(res) => Ok((0, encode_split_along_output(&res))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

/// Split a `SurfacePatch` along an isoparm or 3D surface curve into two named halves with a
/// shut-line gap, emitting `[u32 surfALen, u32 surfBLen, u32 jsonLen, u32 0] + surfA + surfB + JSON`
/// in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_ff_tess_split_along(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_status(run_split_along(unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_modeling_kernel::uv::fxem::decode_fxem;

    fn flat_surface(p00: P3, p10: P3, p01: P3, p11: P3) -> NurbsSurface {
        NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![p00, p01, p10, p11],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn write_utf8(w: &mut BinWriter, s: &str) {
        let b = s.as_bytes();
        w.push_u32(b.len() as u32);
        w.push_bytes(b);
        let rem = (4 + b.len()) & 7;
        if rem != 0 {
            w.push_bytes(&vec![0u8; 8 - rem]);
        }
    }

    fn write_region2(w: &mut BinWriter, region: &[Shape2]) {
        w.push_u32(region.len() as u32);
        w.push_u32(0);
        for shape in region {
            w.push_u32(shape.outer.len() as u32);
            w.push_u32(shape.holes.len() as u32);
            for &p in &shape.outer {
                w.push_f64(p[0]);
                w.push_f64(p[1]);
            }
            for hole in &shape.holes {
                w.push_u32(hole.len() as u32);
                w.push_u32(0);
                for &p in hole {
                    w.push_f64(p[0]);
                    w.push_f64(p[1]);
                }
            }
        }
    }

    fn write_domain_region(w: &mut BinWriter, dr: &DomainRegion) {
        let (kind, view_tag, region) = match &dr.kind {
            DomainRegionKind::Uv(r) => (DOMAIN_REGION_KIND_UV, 0u32, r.as_slice()),
            DomainRegionKind::View { view, region } => {
                let vt = match view {
                    OrthoView::Front => 0,
                    OrthoView::Back => 1,
                    OrthoView::Right => 2,
                    OrthoView::Left => 3,
                    OrthoView::Top => 4,
                    OrthoView::Bottom => 5,
                };
                (DOMAIN_REGION_KIND_VIEW, vt, region.as_slice())
            }
        };
        let flags = if dr.ring.is_some() {
            DOMAIN_REGION_FLAG_HAS_RING
        } else {
            0
        };
        w.push_u32(kind);
        w.push_u32(view_tag);
        w.push_u32(flags);
        w.push_u32(0);
        w.push_f64(dr.ring.unwrap_or(0.0));
        write_region2(w, region);
    }

    fn side_tag(side: PatchSide) -> u32 {
        match side {
            PatchSide::U0 => 0,
            PatchSide::U1 => 1,
            PatchSide::V0 => 2,
            PatchSide::V1 => 3,
        }
    }

    fn write_patch(w: &mut BinWriter, patch: &SurfacePatch) {
        let mut flags = 0u32;
        if patch.name.is_some() {
            flags |= PATCH_FLAG_HAS_NAME;
        }
        if patch.flip {
            flags |= PATCH_FLAG_FLIP;
        }
        if let Some(inf) = patch.inflections {
            flags |= PATCH_FLAG_HAS_INFLECTIONS;
            if inf.u.is_some() {
                flags |= PATCH_FLAG_INFLECTIONS_U;
            }
            if inf.v.is_some() {
                flags |= PATCH_FLAG_INFLECTIONS_V;
            }
        }
        if let Some(tr) = patch.transition {
            flags |= PATCH_FLAG_HAS_TRANSITION;
            if tr.gap.is_some() {
                flags |= PATCH_FLAG_TRANSITION_GAP;
            }
        }
        if patch.support.is_some() {
            flags |= PATCH_FLAG_HAS_SUPPORT;
        }
        w.push_u32(flags);
        w.push_u32(patch.trims.len() as u32);
        w.push_u32(patch.imprints.len() as u32);
        w.push_u32(0);
        write_surface(w, &patch.surface);
        if let Some(name) = &patch.name {
            write_utf8(w, name);
        }
        for trim in &patch.trims {
            write_domain_region(w, trim);
        }
        for imp in &patch.imprints {
            let mut iflags = 0u32;
            if imp.role.is_some() {
                iflags |= IMPRINT_FLAG_HAS_ROLE;
            }
            if imp.tag.is_some() {
                iflags |= IMPRINT_FLAG_HAS_TAG;
            }
            if imp.material.is_some() {
                iflags |= IMPRINT_FLAG_HAS_MATERIAL;
            }
            w.push_u32(iflags);
            w.push_u32(0);
            write_domain_region(w, &imp.region);
            if let Some(role) = &imp.role {
                write_utf8(w, role);
            }
            if let Some(tag) = &imp.tag {
                write_utf8(w, tag);
            }
            if let Some(mat) = &imp.material {
                write_utf8(w, mat);
            }
        }
        if let Some(inf) = patch.inflections {
            w.push_u32(inf.u.unwrap_or(0) as u32);
            w.push_u32(inf.v.unwrap_or(0) as u32);
        }
        if let Some(tr) = patch.transition {
            let kt = match tr.kind {
                TransitionKind::Blend => 0,
                TransitionKind::Corner => 1,
            };
            let ct = match tr.continuity {
                TransitionContinuity::G1 => 0,
                TransitionContinuity::G2 => 1,
            };
            w.push_u32(kt);
            w.push_u32(ct);
            w.push_f64(tr.gap.unwrap_or(0.0));
        }
        if let Some(sup) = &patch.support {
            w.push_u32(sup.sides.len() as u32);
            w.push_u32(sup.offsets.len() as u32);
            for &side in &sup.sides {
                w.push_u32(side_tag(side));
            }
            if (sup.sides.len() & 1) != 0 {
                w.push_u32(0);
            }
            w.push_f64_slice(&sup.offsets);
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

    fn build_append_payload(
        fxem: &[u8],
        patches: &[SurfacePatch],
        names: Option<&[&str]>,
        declared: &[DeclaredSeam],
        flags_extra: u32,
    ) -> Vec<u8> {
        let mut w = BinWriter::with_capacity(512);
        let mut flags = APPEND_FLAG_REMOVE_SLIVERS | flags_extra;
        if names.is_some() {
            flags |= APPEND_FLAG_HAS_NAMES;
        }
        w.push_u32(flags);
        w.push_u32(patches.len() as u32);
        w.push_u32(256);
        w.push_u32(declared.len() as u32);
        w.push_u32(0); // label
        w.push_u32(0); // material
        w.push_u32((-1i32) as u32); // tag
        w.push_u32(fxem.len() as u32);
        w.push_f64(0.001); // chord
        w.push_f64(12.0); // angle
        w.push_f64(1e-5); // weld
        w.push_f64(0.00025); // snap
        w.push_f64(0.0); // sew
        w.push_f64(0.0); // trim_ring
        w.push_f64(1e-5); // tolerance
        w.push_u32(names.map_or(0, |ns| ns.len() as u32));
        w.push_u32(0);
        w.push_bytes(fxem);
        let rem = fxem.len() & 7;
        if rem != 0 {
            w.push_bytes(&vec![0u8; 8 - rem]);
        }
        for p in patches {
            write_patch(&mut w, p);
        }
        if let Some(ns) = names {
            for &n in ns {
                write_utf8(&mut w, n);
            }
        }
        for d in declared {
            w.push_u32(d.a as u32);
            w.push_u32(side_tag(d.side_a));
            w.push_u32(d.b as u32);
            w.push_u32(side_tag(d.side_b));
        }
        w.finish()
    }

    #[test]
    fn append_surface_two_welded_patches_roundtrip_fxem_and_json() {
        let left = SurfacePatch {
            surface: flat_surface(
                [0.0, 0.0, 0.0],
                [1.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [1.0, 1.0, 0.0],
            ),
            name: Some("left".to_string()),
            trims: vec![DomainRegion {
                kind: DomainRegionKind::Uv(vec![Shape2::new(vec![
                    [0.2, 0.2],
                    [0.4, 0.2],
                    [0.4, 0.4],
                    [0.2, 0.4],
                ])]),
                ring: Some(0.02),
            }],
            imprints: vec![SurfaceImprint {
                region: DomainRegion {
                    kind: DomainRegionKind::Uv(vec![Shape2::new(vec![
                        [0.6, 0.6],
                        [0.8, 0.6],
                        [0.8, 0.8],
                        [0.6, 0.8],
                    ])]),
                    ring: None,
                },
                role: Some("badge".to_string()),
                tag: Some("emblem".to_string()),
                material: Some("Chrome".to_string()),
            }],
            flip: false,
            inflections: Some(PatchInflections {
                u: Some(0),
                v: Some(1),
            }),
            transition: None,
            support: Some(PatchSupport {
                sides: vec![PatchSide::U0],
                offsets: vec![0.02],
            }),
        };
        let right = SurfacePatch {
            surface: flat_surface(
                [1.0, 0.0, 0.0],
                [2.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
                [2.0, 1.0, 0.0],
            ),
            name: Some("right".to_string()),
            trims: Vec::new(),
            imprints: Vec::new(),
            flip: false,
            inflections: None,
            transition: None,
            support: None,
        };

        let payload = build_append_payload(
            &[],
            &[left, right],
            Some(&["left", "right"]),
            &[DeclaredSeam {
                a: 0,
                side_a: PatchSide::U1,
                b: 1,
                side_b: PatchSide::U0,
            }],
            APPEND_FLAG_HAS_CHORD | APPEND_FLAG_HAS_ANGLE,
        );

        let (status, blob) = run_append_surface(&payload).unwrap();
        assert_eq!(status, 0);
        let fxem_len = u32::from_le_bytes(blob[0..4].try_into().unwrap()) as usize;
        let json_len = u32::from_le_bytes(blob[4..8].try_into().unwrap()) as usize;
        assert_eq!(8 + fxem_len + json_len, blob.len());

        let mesh = decode_fxem(&blob[8..8 + fxem_len]).unwrap();
        assert!(mesh.face_count() >= 4);
        assert!(mesh.material_names.iter().any(|m| m == "Chrome"));
        assert!(mesh.tag_names.iter().any(|t| t == "emblem"));
        assert!(mesh.tag_names.iter().any(|t| t == "support"));

        let json_str = std::str::from_utf8(&blob[8 + fxem_len..]).unwrap();
        assert!(json_str.contains("\"counts\":{"));
        assert!(json_str.contains("\"badge\":"));
        assert!(json_str.contains("\"right\":"));
        assert!(json_str.contains("\"seams\":[{\"owner\":0,\"seam\":{\"a\":\"left\",\"sideA\":\"u1\",\"b\":\"right\",\"sideB\":\"u0\""));
        assert!(json_str.contains("\"trimLoops\":[["));

        // Verify appending onto an existing non-empty FXEM mesh succeeds and grows face count.
        let base_fxem = &blob[8..8 + fxem_len];
        let extra = SurfacePatch {
            surface: flat_surface(
                [0.0, 2.0, 0.0],
                [1.0, 2.0, 0.0],
                [0.0, 3.0, 0.0],
                [1.0, 3.0, 0.0],
            ),
            name: Some("extra".to_string()),
            trims: Vec::new(),
            imprints: Vec::new(),
            flip: false,
            inflections: None,
            transition: None,
            support: None,
        };
        let payload2 = build_append_payload(base_fxem, &[extra], None, &[], 0);
        let (status2, blob2) = run_append_surface(&payload2).unwrap();
        assert_eq!(status2, 0);
        let fxem_len2 = u32::from_le_bytes(blob2[0..4].try_into().unwrap()) as usize;
        let mesh2 = decode_fxem(&blob2[8..8 + fxem_len2]).unwrap();
        assert_eq!(mesh2.face_count(), mesh.face_count() + 1);
    }

    #[test]
    fn append_surface_empty_patches_returns_domain_error_status_1() {
        let payload = build_append_payload(&[], &[], None, &[], 0);
        let (status, err_blob) = run_append_surface(&payload).unwrap();
        assert_eq!(status, 1);
        let err_json = String::from_utf8(err_blob).unwrap();
        assert!(err_json.contains("\"code\":\"model-invalid-argument\""));
        assert!(err_json.contains("patches has at least one patch"));
    }

    #[test]
    fn split_along_iso_and_curve_roundtrip() {
        let patch = SurfacePatch {
            surface: flat_surface(
                [0.0, 0.0, 0.0],
                [2.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [2.0, 1.0, 0.0],
            ),
            name: Some("door".to_string()),
            trims: Vec::new(),
            imprints: vec![SurfaceImprint {
                region: DomainRegion {
                    kind: DomainRegionKind::View {
                        view: OrthoView::Front,
                        region: vec![Shape2::new(vec![
                            [0.1, 0.1],
                            [0.3, 0.1],
                            [0.3, 0.3],
                            [0.1, 0.3],
                        ])],
                    },
                    ring: None,
                },
                role: Some("handle".to_string()),
                tag: None,
                material: None,
            }],
            flip: true,
            inflections: Some(PatchInflections {
                u: Some(1),
                v: None,
            }),
            transition: Some(PatchTransition {
                kind: TransitionKind::Blend,
                continuity: TransitionContinuity::G2,
                gap: Some(1e-4),
            }),
            support: Some(PatchSupport {
                sides: vec![PatchSide::V0, PatchSide::V1],
                offsets: vec![0.003],
            }),
        };

        // 1. Isoparm split along u = 0.5 with gap = 0.01 and ring = 0.004
        let mut w = BinWriter::with_capacity(512);
        w.push_u32(SPLIT_CUT_ISO);
        w.push_u32(SPLIT_FLAG_HAS_RING);
        w.push_u32(0); // u
        w.push_u32(0);
        w.push_f64(0.01); // gap
        w.push_f64(0.004); // ring
        w.push_f64(0.5); // t
        write_utf8(&mut w, "front_door");
        write_utf8(&mut w, "rear_door");
        write_patch(&mut w, &patch);
        let iso_payload = w.finish();

        let (status, blob) = run_split_along(&iso_payload).unwrap();
        assert_eq!(status, 0);
        let surf_a_len = u32::from_le_bytes(blob[0..4].try_into().unwrap()) as usize;
        let surf_b_len = u32::from_le_bytes(blob[4..8].try_into().unwrap()) as usize;
        let json_len = u32::from_le_bytes(blob[8..12].try_into().unwrap()) as usize;
        assert_eq!(16 + surf_a_len + surf_b_len + json_len, blob.len());

        let mut ra = BinReader::new(&blob[16..16 + surf_a_len]);
        let surf_a = decode_surface(&mut ra).unwrap();
        let mut rb = BinReader::new(&blob[16 + surf_a_len..16 + surf_a_len + surf_b_len]);
        let surf_b = decode_surface(&mut rb).unwrap();
        assert_eq!(surf_a.nu, 2);
        assert_eq!(surf_b.nu, 2);

        let meta_json = std::str::from_utf8(&blob[16 + surf_a_len + surf_b_len..]).unwrap();
        assert!(meta_json.contains("\"deviation\":0"));
        assert!(meta_json.contains("\"name\":\"front_door\""));
        assert!(meta_json.contains("\"name\":\"rear_door\""));
        assert!(meta_json.contains("\"flip\":true"));
        assert!(meta_json.contains("\"view\":\"front\""));
        assert!(meta_json.contains("\"ring\":0.004"));
        assert!(meta_json.contains("\"kind\":\"blend\",\"continuity\":\"G2\""));

        // 2. Curve split along x = 1.0 from y = 0 to y = 1
        let cut_curve = NurbsCurve {
            degree: 1,
            points: vec![[1.0, 0.0, 0.0], [1.0, 1.0, 0.0]],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };
        let mut wc = BinWriter::with_capacity(512);
        wc.push_u32(SPLIT_CUT_CURVE);
        wc.push_u32(SPLIT_FLAG_HAS_CURVE_TOLERANCE);
        wc.push_u32(0);
        wc.push_u32(0);
        wc.push_f64(0.01); // gap
        wc.push_f64(0.0); // ring
        wc.push_f64(1e-4); // tolerance
        write_utf8(&mut wc, "left_half");
        write_utf8(&mut wc, "right_half");
        write_patch(&mut wc, &patch);
        write_curve_test(&mut wc, &cut_curve);
        let curve_payload = wc.finish();

        let (c_status, c_blob) = run_split_along(&curve_payload).unwrap();
        assert_eq!(c_status, 0);
        let ca_len = u32::from_le_bytes(c_blob[0..4].try_into().unwrap()) as usize;
        let cb_len = u32::from_le_bytes(c_blob[4..8].try_into().unwrap()) as usize;
        let c_meta = std::str::from_utf8(&c_blob[16 + ca_len + cb_len..]).unwrap();
        assert!(c_meta.contains("\"name\":\"left_half\""));
        assert!(c_meta.contains("\"name\":\"right_half\""));

        // 3. Invalid gap returns domain error status 1
        let mut we = BinWriter::with_capacity(512);
        we.push_u32(SPLIT_CUT_ISO);
        we.push_u32(0);
        we.push_u32(0);
        we.push_u32(0);
        we.push_f64(-0.01); // invalid gap
        we.push_f64(0.0);
        we.push_f64(0.5);
        write_utf8(&mut we, "a");
        write_utf8(&mut we, "b");
        write_patch(&mut we, &patch);
        let err_payload = we.finish();
        let (e_status, e_blob) = run_split_along(&err_payload).unwrap();
        assert_eq!(e_status, 1);
        let e_json = String::from_utf8(e_blob).unwrap();
        assert!(e_json.contains("\"code\":\"model-invalid-argument\""));
        assert!(e_json.contains("gap is a finite number of meters > 0"));
    }

    #[test]
    fn rejects_malformed_payloads_cleanly() {
        assert!(run_append_surface(&[]).is_err());
        assert!(run_split_along(&[]).is_err());
        assert!(run_append_surface(&[0u8; 16]).is_err());
        assert!(run_split_along(&[0u8; 16]).is_err());
    }

    #[test]
    fn append_surface_mesh_in_place_updates_handle_and_names() {
        use crate::{mk_mesh_create, mk_mesh_dispose, RT};

        let left = SurfacePatch {
            surface: flat_surface(
                [0.0, 0.0, 0.0],
                [1.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [1.0, 1.0, 0.0],
            ),
            name: Some("left".to_string()),
            trims: Vec::new(),
            imprints: vec![SurfaceImprint {
                region: DomainRegion {
                    kind: DomainRegionKind::Uv(vec![Shape2::new(vec![
                        [0.2, 0.2],
                        [0.8, 0.2],
                        [0.8, 0.8],
                        [0.2, 0.8],
                    ])]),
                    ring: None,
                },
                role: Some("badge".to_string()),
                tag: Some("emblem".to_string()),
                material: Some("Chrome".to_string()),
            }],
            flip: false,
            inflections: None,
            transition: None,
            support: None,
        };
        let extra = SurfacePatch {
            surface: flat_surface(
                [0.0, 2.0, 0.0],
                [1.0, 2.0, 0.0],
                [0.0, 3.0, 0.0],
                [1.0, 3.0, 0.0],
            ),
            name: Some("extra".to_string()),
            trims: Vec::new(),
            imprints: Vec::new(),
            flip: false,
            inflections: None,
            transition: None,
            support: None,
        };

        let handle = mk_mesh_create();
        let payload1 = build_append_payload(&[], &[left], None, &[], 0);
        assert_eq!(run_append_surface_mesh(handle, &payload1), 0);
        let json1 = RT.with(|rt| String::from_utf8(rt.borrow().last_blob.clone()).unwrap());
        assert!(json1.contains("\"counts\":{"));
        assert!(json1.contains("\"badge\":"));
        assert!(json1.contains("\"names\":{"));
        assert!(json1.contains("\"Chrome\""));
        assert!(json1.contains("\"emblem\""));
        let faces_after_1 = RT.with(|rt| rt.borrow().mesh(handle).unwrap().face_count());
        assert!(faces_after_1 >= 2);

        // Append second patch in-place onto same handle without FXEM roundtrip
        let payload2 = build_append_payload(&[], &[extra], None, &[], 0);
        assert_eq!(run_append_surface_mesh(handle, &payload2), 0);
        let faces_after_2 = RT.with(|rt| rt.borrow().mesh(handle).unwrap().face_count());
        assert_eq!(faces_after_2, faces_after_1 + 1);

        // Empty patches returns domain error status 1
        let empty_payload = build_append_payload(&[], &[], None, &[], 0);
        assert_eq!(run_append_surface_mesh(handle, &empty_payload), 1);

        // Non-empty fxem_bytes rejected as malformed (< 0)
        let bad_payload = build_append_payload(&[1, 2, 3, 4], &[], None, &[], 0);
        assert!(run_append_surface_mesh(handle, &bad_payload) < 0);

        // Invalid handle returns < 0
        assert_eq!(mk_mesh_dispose(handle), 0);
        assert!(run_append_surface_mesh(handle, &payload2) < 0);
    }
}
