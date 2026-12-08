//! Scalar C-ABI WASM exports for B-Rep booleans, housing, patterns, fillet/chamfer/offset
//! geometry, solid feature builders (draft, revolve-shell, pipe-elbow, tub, loft, sweep,
//! revolve-profile, rail-shell, ring-fit), CDT, trimmed-face triangulation, FXEM tessellation,
//! and collider primitive fitting.
//!
//! Status convention for `-> i32` exports (matching `brep.rs` and `nurbs.rs`):
//! - `0`: succeeded (`rt.last_blob` holds the output payload)
//! - `1`: domain/validation error (`rt.last_blob` holds structured `BevelError` JSON)
//! - `< 0`: kernel/FFI error (`rt.last_error_*` holds `KernelError`)

use std::collections::BTreeMap;
use std::fmt::Write as _;

use forgeax_modeling_kernel::brep::assembler::ShapeAssembler;
use forgeax_modeling_kernel::brep::blend::{section_of, BlendFamily, BlendSection, BlendSide};
use forgeax_modeling_kernel::brep::boolean::{boolean_solids, BooleanOp};
use forgeax_modeling_kernel::brep::cdt::triangulate_rings;
use forgeax_modeling_kernel::brep::chamfer::{chamfer_between, chamfer_edge_geometry};
use forgeax_modeling_kernel::brep::collider_fit::{
    collider_fit, ColliderCandidate, ColliderFitOptions, ColliderFitReport,
};
use forgeax_modeling_kernel::brep::draft::{drafted_prism, DraftedPrismOptions};
use forgeax_modeling_kernel::brep::elbow::{pipe_elbow, PipeElbowOptions};
use forgeax_modeling_kernel::brep::fillet::{
    fillet_between, fillet_box, fillet_cylinder, fillet_edge_geometry, fillet_prism, EdgeBlend,
    FilletBoxOptions, FilletCylinderOptions, FilletPrismOptions,
};
use forgeax_modeling_kernel::brep::housing::{housing, HousingOptions};
use forgeax_modeling_kernel::brep::loft::{loft, LoftMode, LoftOptions, LoftSection};
use forgeax_modeling_kernel::brep::offset::offset_surface;
use forgeax_modeling_kernel::brep::pattern::{
    apply_pattern, circular_pattern, linear_pattern, mirror_pair, CircularPatternOptions,
    LinearPatternOptions, PatternLine,
};
use forgeax_modeling_kernel::brep::rail_shell::{build_rail_shell, RailShellInput};
use forgeax_modeling_kernel::brep::revolve_profile::{
    revolve_profile, ProfileSegment, RevolveProfileOptions,
};
use forgeax_modeling_kernel::brep::ring_fit::{fit_ring_u_curve, ring_trim_curve};
use forgeax_modeling_kernel::brep::section2d::Element2;
use forgeax_modeling_kernel::brep::shell::{revolve_shell, RevolveShellOptions};
use forgeax_modeling_kernel::brep::sweep::{sweep, SweepOptions};
use forgeax_modeling_kernel::brep::tessellate::{
    tessellate_sampled, SampledMesh, TessellateOptions, UvOptions,
};
use forgeax_modeling_kernel::brep::tessellate_trimmed::{
    triangulate_trimmed, TrimRing, TrimmedOptions,
};
use forgeax_modeling_kernel::brep::tolerance::ToleranceOptions;
use forgeax_modeling_kernel::brep::tub::{tub, TubOptions};
use forgeax_modeling_kernel::brep::types::{
    brep_fail, BrepDetailCode, BrepShape, Curve, Frame, Surface,
};
use forgeax_modeling_kernel::brep::vec::{P2, P3};
use forgeax_modeling_kernel::brep::wire::encode_fxbr;
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::mesh::NONE;
use forgeax_modeling_kernel::nurbs::types::{NurbsCurve, NurbsSurface};
use forgeax_modeling_kernel::ops::bevel_full::BevelError;
use forgeax_modeling_kernel::query::export_mesh::compact_edit_mesh_with_names;
use forgeax_modeling_kernel::uv::fxem::{encode_fxem, encode_fxem_dense, FxemNames};

use crate::brep::{insert_brep_shape, run_counted, with_brep_shape, with_brep_shapes2};
use crate::kernel_status;

// ---- Wire Constants -----------------------------------------------------------------------

const BOOLEAN_OP_UNION: u32 = 0;
const BOOLEAN_OP_DIFFERENCE: u32 = 1;
const BOOLEAN_OP_INTERSECT: u32 = 2;

const HOUSING_FLAG_LABEL: u32 = 1 << 0;

const PATTERN_OP_LINEAR: u32 = 0;
const PATTERN_OP_CIRCULAR: u32 = 1;
const PATTERN_OP_MIRROR_PAIR: u32 = 2;
const PATTERN_OP_APPLY: u32 = 3;
const PATTERN_CIRCULAR_FLAG_SWEEP: u32 = 1 << 0;

const FILLET_BUILD_OP_BOX: u32 = 0;
const FILLET_BUILD_OP_CYLINDER: u32 = 1;
const FILLET_BUILD_OP_PRISM: u32 = 2;

const COMMON_FLAG_TOL: u32 = 1 << 0;
const COMMON_FLAG_MAX_TOL: u32 = 1 << 1;
const COMMON_FLAG_LABEL: u32 = 1 << 2;

const SHELL_FLAG_TOL: u32 = 1 << 0;
const SHELL_FLAG_MAX_TOL: u32 = 1 << 1;
const SHELL_FLAG_FRAME: u32 = 1 << 2;
const SHELL_FLAG_LABEL: u32 = 1 << 3;
const SHELL_FLAG_ROLE: u32 = 1 << 4;

const EDGE_BLEND_OP_FILLET_EDGE: u32 = 0;
const EDGE_BLEND_OP_CHAMFER_EDGE: u32 = 1;
const EDGE_BLEND_OP_FILLET_BETWEEN: u32 = 2;
const EDGE_BLEND_OP_CHAMFER_BETWEEN: u32 = 3;
const EDGE_BLEND_OP_SECTION_OF: u32 = 4;
const EDGE_BLEND_OP_OFFSET_SURFACE: u32 = 5;

const SOLID_OP_DRAFTED_PRISM: u32 = 0;
const SOLID_OP_REVOLVE_SHELL: u32 = 1;
const SOLID_OP_PIPE_ELBOW: u32 = 2;
const SOLID_OP_TUB: u32 = 3;
const SOLID_OP_LOFT: u32 = 4;
const SOLID_OP_SWEEP: u32 = 5;
const SOLID_OP_REVOLVE_PROFILE: u32 = 6;
const SOLID_OP_RAIL_SHELL: u32 = 7;
const SOLID_OP_RING_TRIM_CURVE: u32 = 8;
const SOLID_OP_FIT_RING_U_CURVE: u32 = 9;

const LOFT_FLAG_TOL: u32 = 1 << 0;
const LOFT_FLAG_MAX_TOL: u32 = 1 << 1;
const LOFT_FLAG_LABEL: u32 = 1 << 2;
const LOFT_FLAG_ROLE: u32 = 1 << 3;
const LOFT_FLAG_MODE: u32 = 1 << 4;
const LOFT_FLAG_SAMPLES: u32 = 1 << 5;

const SWEEP_FLAG_TOL: u32 = 1 << 0;
const SWEEP_FLAG_MAX_TOL: u32 = 1 << 1;
const SWEEP_FLAG_LABEL: u32 = 1 << 2;
const SWEEP_FLAG_ROLE: u32 = 1 << 3;
const SWEEP_FLAG_RANGE: u32 = 1 << 4;
const SWEEP_FLAG_STATIONS: u32 = 1 << 5;
const SWEEP_FLAG_FIT_TOL: u32 = 1 << 6;
const SWEEP_FLAG_TWIST: u32 = 1 << 7;
const SWEEP_FLAG_X_HINT: u32 = 1 << 8;

const REVOLVE_PROF_FLAG_TOL: u32 = 1 << 0;
const REVOLVE_PROF_FLAG_MAX_TOL: u32 = 1 << 1;
const REVOLVE_PROF_FLAG_FRAME: u32 = 1 << 2;
const REVOLVE_PROF_FLAG_LABEL: u32 = 1 << 3;
const REVOLVE_PROF_FLAG_ROLE: u32 = 1 << 4;
const REVOLVE_PROF_FLAG_ANGLE: u32 = 1 << 5;

const RAIL_FLAG_TOL: u32 = 1 << 0;
const RAIL_FLAG_MAX_TOL: u32 = 1 << 1;
const RAIL_FLAG_ROLE: u32 = 1 << 2;
const RAIL_FLAG_CLOSED: u32 = 1 << 3;

const TRIMMED_FLAG_CHORD: u32 = 1 << 0;
const TRIMMED_FLAG_MIN_ANGLE: u32 = 1 << 1;
const TRIMMED_FLAG_SPACING: u32 = 1 << 2;

const TESS_FLAG_ANGLE: u32 = 1 << 0;
const TESS_FLAG_CHORD: u32 = 1 << 1;
const TESS_FLAG_CREASE: u32 = 1 << 2;
const TESS_FLAG_UV: u32 = 1 << 3;
const TESS_FLAG_UV_GUTTER: u32 = 1 << 4;

const COLLIDER_FLAG_ANGLE: u32 = 1 << 0;
const COLLIDER_FLAG_CHORD: u32 = 1 << 1;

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

fn finish_shape_result(res: Result<BrepShape, BevelError>) -> Result<(i32, Vec<u8>), KernelError> {
    match res {
        Ok(shape) => Ok((0, encode_handle_fxbr(shape))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn finish_shape_list_result(
    res: Result<Vec<BrepShape>, BevelError>,
) -> Result<(i32, Vec<u8>), KernelError> {
    match res {
        Ok(shapes) => Ok((0, encode_shape_list(shapes))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn decode_boolean_op(op_tag: u32) -> Result<BooleanOp, KernelError> {
    match op_tag {
        BOOLEAN_OP_UNION => Ok(BooleanOp::Union),
        BOOLEAN_OP_DIFFERENCE => Ok(BooleanOp::Difference),
        BOOLEAN_OP_INTERSECT => Ok(BooleanOp::Intersection),
        _ => Err(KernelError::invalid_value("op_tag", "unknown boolean op")),
    }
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

    fn u64(&mut self) -> Option<u64> {
        let b = self.take(8)?;
        Some(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn f64(&mut self) -> Option<f64> {
        Some(f64::from_bits(self.u64()?))
    }

    fn p2(&mut self) -> Option<P2> {
        Some([self.f64()?, self.f64()?])
    }

    fn p3(&mut self) -> Option<P3> {
        Some([self.f64()?, self.f64()?, self.f64()?])
    }

    fn frame(&mut self) -> Option<Frame> {
        Some(Frame {
            o: self.p3()?,
            x: self.p3()?,
            y: self.p3()?,
            z: self.p3()?,
        })
    }

    fn utf8(&mut self, len: usize) -> Option<String> {
        let raw = self.take(len)?;
        std::str::from_utf8(raw).ok().map(str::to_string)
    }

    fn p2_vec(&mut self, count: usize) -> Option<Vec<P2>> {
        let byte_len = count.checked_mul(16)?;
        if self.remaining() < byte_len {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push(self.p2()?);
        }
        Some(out)
    }

    fn p3_vec(&mut self, count: usize) -> Option<Vec<P3>> {
        let byte_len = count.checked_mul(24)?;
        if self.remaining() < byte_len {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push(self.p3()?);
        }
        Some(out)
    }

    fn f64_vec(&mut self, count: usize) -> Option<Vec<f64>> {
        let byte_len = count.checked_mul(8)?;
        if self.remaining() < byte_len {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push(self.f64()?);
        }
        Some(out)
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

    fn u64_vec(&mut self, count: usize) -> Option<Vec<u64>> {
        let byte_len = count.checked_mul(8)?;
        if self.remaining() < byte_len {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push(self.u64()?);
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

    fn push_u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    fn push_u16(&mut self, v: u16) {
        self.buf.extend_from_slice(&v.to_le_bytes());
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

    fn push_p2(&mut self, p: P2) {
        self.push_f64(p[0]);
        self.push_f64(p[1]);
    }

    fn push_p3(&mut self, p: P3) {
        self.push_f64(p[0]);
        self.push_f64(p[1]);
        self.push_f64(p[2]);
    }

    fn push_frame(&mut self, f: &Frame) {
        self.push_p3(f.o);
        self.push_p3(f.x);
        self.push_p3(f.y);
        self.push_p3(f.z);
    }

    fn push_bytes(&mut self, s: &[u8]) {
        self.buf.extend_from_slice(s);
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

// ---- Shared Envelopes & Geometry Record Codecs --------------------------------------------

fn encode_handle_fxbr(shape: BrepShape) -> Vec<u8> {
    let fxbr = encode_fxbr(&shape);
    let handle = insert_brep_shape(shape);
    let mut w = BinWriter::with_capacity(16 + fxbr.len());
    w.push_u64(handle);
    w.push_u32(fxbr.len() as u32);
    w.push_u32(0);
    w.push_bytes(&fxbr);
    w.finish()
}

fn encode_shape_list(shapes: Vec<BrepShape>) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(8 + shapes.len() * 256);
    w.push_u32(shapes.len() as u32);
    w.push_u32(0);
    for shape in shapes {
        let fxbr = encode_fxbr(&shape);
        let handle = insert_brep_shape(shape);
        w.push_u64(handle);
        w.push_u32(fxbr.len() as u32);
        w.push_u32(0);
        w.push_bytes(&fxbr);
        w.pad8();
    }
    w.finish()
}

fn read_nurbs_curve_body(
    r: &mut BinReader<'_>,
    degree: usize,
    has_weights: bool,
    point_count: usize,
    knot_count: usize,
) -> Option<NurbsCurve> {
    let points = r.p3_vec(point_count)?;
    let weights = if has_weights {
        Some(r.f64_vec(point_count)?)
    } else {
        None
    };
    let knots = r.f64_vec(knot_count)?;
    Some(NurbsCurve {
        degree,
        points,
        weights,
        knots,
    })
}

fn write_nurbs_curve_body(w: &mut BinWriter, nc: &NurbsCurve) {
    for &p in &nc.points {
        w.push_p3(p);
    }
    if let Some(weights) = &nc.weights {
        for &wt in weights {
            w.push_f64(wt);
        }
    }
    for &k in &nc.knots {
        w.push_f64(k);
    }
}

fn write_nurbs_curve_standalone(w: &mut BinWriter, nc: &NurbsCurve) {
    w.push_u32(nc.degree as u32);
    w.push_u32(if nc.weights.is_some() { 1 } else { 0 });
    w.push_u32(nc.points.len() as u32);
    w.push_u32(nc.knots.len() as u32);
    write_nurbs_curve_body(w, nc);
}

fn read_curve_record(r: &mut BinReader<'_>) -> Option<Curve> {
    let tag = r.u8()?;
    let cflags = r.u8()?;
    let cres = r.u16()?;
    let aux = r.u32()?;
    if cres != 0 {
        return None;
    }
    match tag {
        0 if cflags == 0 && aux == 0 => Some(Curve::Line {
            o: r.p3()?,
            d: r.p3()?,
        }),
        1 if cflags == 0 && aux == 0 => Some(Curve::Circle {
            frame: r.frame()?,
            radius: r.f64()?,
        }),
        2 if cflags == 0 && aux == 0 => Some(Curve::Ellipse {
            frame: r.frame()?,
            a: r.f64()?,
            b: r.f64()?,
        }),
        3 if cflags <= 1 => {
            let point_count = r.u32()? as usize;
            let knot_count = r.u32()? as usize;
            Some(Curve::Nurbs(read_nurbs_curve_body(
                r,
                aux as usize,
                cflags == 1,
                point_count,
                knot_count,
            )?))
        }
        _ => None,
    }
}

fn write_curve_record(w: &mut BinWriter, curve: &Curve) {
    match curve {
        Curve::Line { o, d } => {
            w.push_u32(0);
            w.push_u32(0);
            w.push_p3(*o);
            w.push_p3(*d);
        }
        Curve::Circle { frame, radius } => {
            w.push_u32(1);
            w.push_u32(0);
            w.push_frame(frame);
            w.push_f64(*radius);
        }
        Curve::Ellipse { frame, a, b } => {
            w.push_u32(2);
            w.push_u32(0);
            w.push_frame(frame);
            w.push_f64(*a);
            w.push_f64(*b);
        }
        Curve::Nurbs(nc) => {
            w.push_u8(3);
            w.push_u8(if nc.weights.is_some() { 1 } else { 0 });
            w.push_u16(0);
            w.push_u32(nc.degree as u32);
            w.push_u32(nc.points.len() as u32);
            w.push_u32(nc.knots.len() as u32);
            write_nurbs_curve_body(w, nc);
        }
    }
}

fn read_surface_record(r: &mut BinReader<'_>) -> Option<Surface> {
    let tag = r.u8()?;
    let sflags = r.u8()?;
    let sres = r.u16()?;
    let aux = r.u32()?;
    if sres != 0 {
        return None;
    }
    match tag {
        0 if sflags == 0 && aux == 0 => Some(Surface::Plane { frame: r.frame()? }),
        1 if sflags == 0 && aux == 0 => Some(Surface::Cylinder {
            frame: r.frame()?,
            radius: r.f64()?,
        }),
        2 if sflags == 0 && aux == 0 => Some(Surface::Sphere {
            frame: r.frame()?,
            radius: r.f64()?,
        }),
        3 if sflags == 0 && aux == 0 => Some(Surface::Cone {
            frame: r.frame()?,
            radius: r.f64()?,
            half_angle: r.f64()?,
        }),
        4 if sflags == 0 && aux == 0 => Some(Surface::Torus {
            frame: r.frame()?,
            major: r.f64()?,
            minor: r.f64()?,
        }),
        5 if sflags <= 1 => {
            let degree_u = aux as usize;
            let degree_v = r.u32()? as usize;
            let nu = r.u32()? as usize;
            let nv = r.u32()? as usize;
            let ku_len = r.u32()? as usize;
            let kv_len = r.u32()? as usize;
            let pad = r.u32()?;
            if pad != 0 {
                return None;
            }
            let count = nu.checked_mul(nv)?;
            let points = r.p3_vec(count)?;
            let weights = if sflags == 1 {
                Some(r.f64_vec(count)?)
            } else {
                None
            };
            let knots_u = r.f64_vec(ku_len)?;
            let knots_v = r.f64_vec(kv_len)?;
            Some(Surface::Nurbs(NurbsSurface {
                degree_u,
                degree_v,
                nu,
                nv,
                points,
                weights,
                knots_u,
                knots_v,
            }))
        }
        _ => None,
    }
}

fn write_surface_record(w: &mut BinWriter, surface: &Surface) {
    match surface {
        Surface::Plane { frame } => {
            w.push_u32(0);
            w.push_u32(0);
            w.push_frame(frame);
        }
        Surface::Cylinder { frame, radius } => {
            w.push_u32(1);
            w.push_u32(0);
            w.push_frame(frame);
            w.push_f64(*radius);
        }
        Surface::Sphere { frame, radius } => {
            w.push_u32(2);
            w.push_u32(0);
            w.push_frame(frame);
            w.push_f64(*radius);
        }
        Surface::Cone {
            frame,
            radius,
            half_angle,
        } => {
            w.push_u32(3);
            w.push_u32(0);
            w.push_frame(frame);
            w.push_f64(*radius);
            w.push_f64(*half_angle);
        }
        Surface::Torus {
            frame,
            major,
            minor,
        } => {
            w.push_u32(4);
            w.push_u32(0);
            w.push_frame(frame);
            w.push_f64(*major);
            w.push_f64(*minor);
        }
        Surface::Nurbs(ns) => {
            w.push_u8(5);
            w.push_u8(if ns.weights.is_some() { 1 } else { 0 });
            w.push_u16(0);
            w.push_u32(ns.degree_u as u32);
            w.push_u32(ns.degree_v as u32);
            w.push_u32(ns.nu as u32);
            w.push_u32(ns.nv as u32);
            w.push_u32(ns.knots_u.len() as u32);
            w.push_u32(ns.knots_v.len() as u32);
            w.push_u32(0);
            for &p in &ns.points {
                w.push_p3(p);
            }
            if let Some(weights) = &ns.weights {
                for &wt in weights {
                    w.push_f64(wt);
                }
            }
            for &k in &ns.knots_u {
                w.push_f64(k);
            }
            for &k in &ns.knots_v {
                w.push_f64(k);
            }
        }
    }
}

fn read_blend_side(r: &mut BinReader<'_>) -> Option<BlendSide> {
    let reversed = r.u32()? != 0;
    let _pad = r.u32()?;
    let inward = r.p3()?;
    let surface = read_surface_record(r)?;
    Some(BlendSide {
        surface,
        reversed,
        inward,
    })
}

fn write_element2(w: &mut BinWriter, e: &Element2) {
    match e {
        Element2::Line { p, n } => {
            w.push_u32(0);
            w.push_u32(0);
            w.push_p2(*p);
            w.push_p2(*n);
        }
        Element2::Arc { c, r, sign } => {
            w.push_u32(1);
            w.push_i32(*sign as i32);
            w.push_p2(*c);
            w.push_f64(*r);
        }
    }
}

fn write_blend_section(w: &mut BinWriter, sec: &BlendSection) {
    let family_id = match sec.family {
        BlendFamily::Extrusion => 0u32,
        BlendFamily::Revolution => 1u32,
    };
    w.push_u32(family_id);
    w.push_u32(0);
    w.push_p3(sec.origin);
    w.push_p3(sec.axis);
    w.push_p3(sec.x);
    w.push_p3(sec.y);
    w.push_p2(sec.ta);
    w.push_p2(sec.tb);
    w.push_p2(sec.at);
    write_element2(w, &sec.a);
    write_element2(w, &sec.b);
    write_curve_record(w, &sec.edge);
}

fn encode_edge_blend(blend: &EdgeBlend) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(512);
    let family_id = match blend.family {
        BlendFamily::Extrusion => 0u32,
        BlendFamily::Revolution => 1u32,
    };
    let mut flags = 0u32;
    if blend.convex {
        flags |= 1 << 0;
    }
    if blend.reversed {
        flags |= 1 << 1;
    }
    if blend.spine.is_some() {
        flags |= 1 << 2;
    }
    w.push_u32(family_id);
    w.push_u32(flags);
    w.push_p2(blend.center);
    w.push_p2(blend.a);
    w.push_p2(blend.b);
    write_surface_record(&mut w, &blend.surface);
    if let Some(spine) = &blend.spine {
        write_curve_record(&mut w, spine);
    }
    write_curve_record(&mut w, &blend.contact_a);
    write_curve_record(&mut w, &blend.contact_b);
    write_blend_section(&mut w, &blend.section);
    w.finish()
}

struct CommonTolLabel {
    tol: Option<f64>,
    max_tol: Option<f64>,
    label: Option<String>,
}

fn read_common_tol_label(r: &mut BinReader<'_>) -> Option<CommonTolLabel> {
    let flags = r.u32()?;
    let label_len = r.u32()? as usize;
    let tol_val = r.f64()?;
    let max_tol_val = r.f64()?;
    let label = if (flags & COMMON_FLAG_LABEL) != 0 {
        Some(r.utf8(label_len)?)
    } else {
        if label_len != 0 {
            r.take(label_len)?;
        }
        None
    };
    r.align8()?;
    Some(CommonTolLabel {
        tol: if (flags & COMMON_FLAG_TOL) != 0 {
            Some(tol_val)
        } else {
            None
        },
        max_tol: if (flags & COMMON_FLAG_MAX_TOL) != 0 {
            Some(max_tol_val)
        } else {
            None
        },
        label,
    })
}

fn read_hole_rings_2d(r: &mut BinReader<'_>, count: usize) -> Option<Vec<Vec<P2>>> {
    let mut holes = Vec::with_capacity(count.min(r.remaining() / 8));
    for _ in 0..count {
        let len = r.u32()? as usize;
        let _pad = r.u32()?;
        holes.push(r.p2_vec(len)?);
    }
    Some(holes)
}

// ---- 1. Booleans, Housing & Patterns ------------------------------------------------------

/// Exact solid boolean (`0=union`, `1=difference`, `2=intersect`) on two retained B-Rep handles.
/// Returns `[u64 handle, u32 fxbr_len, u32 0, fxbr_bytes]` in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_brep_op_boolean(a: u64, b: u64, op_tag: u32) -> i32 {
    finish_status((|| {
        let op = decode_boolean_op(op_tag)?;
        let res = with_brep_shapes2(a, b, |sa, sb| run_counted(|| boolean_solids(sa, sb, op)))
            .ok_or_else(KernelError::invalid_handle)?;
        finish_shape_result(res)
    })())
}

fn run_housing(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let flags = r.u32().ok_or_else(|| malformed("housing"))?;
    let label_len = r.u32().ok_or_else(|| malformed("housing"))? as usize;
    let size = r.p3().ok_or_else(|| malformed("housing"))?;
    let boss_x = r.f64().ok_or_else(|| malformed("housing"))?;
    let boss_radius = r.f64().ok_or_else(|| malformed("housing"))?;
    let boss_height = r.f64().ok_or_else(|| malformed("housing"))?;
    let bore_radius = r.f64().ok_or_else(|| malformed("housing"))?;
    let label = if (flags & HOUSING_FLAG_LABEL) != 0 {
        Some(r.utf8(label_len).ok_or_else(|| malformed("housing"))?)
    } else {
        if label_len != 0 {
            r.take(label_len).ok_or_else(|| malformed("housing"))?;
        }
        None
    };
    let opts = HousingOptions {
        size,
        boss_x,
        boss_radius,
        boss_height,
        bore_radius,
        label,
    };
    finish_shape_result(run_counted(|| housing(&opts)))
}

/// Exact housing solid builder (base box + cylindrical boss union - coaxial through-bore).
#[no_mangle]
pub extern "C" fn mk_brep_op_housing(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_status(run_housing(unsafe { read_bytes(payload_ptr, payload_len) }))
}

fn run_pattern(op_id: u32, handle: u64, bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    match op_id {
        PATTERN_OP_LINEAR => {
            let count = r.u32().ok_or_else(|| malformed("pattern"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("pattern"))?;
            let direction = r.p3().ok_or_else(|| malformed("pattern"))?;
            let spacing = r.f64().ok_or_else(|| malformed("pattern"))?;
            let opts = LinearPatternOptions {
                direction,
                spacing,
                count,
            };
            let res = with_brep_shape(handle, |tool| run_counted(|| linear_pattern(tool, &opts)))
                .ok_or_else(KernelError::invalid_handle)?;
            finish_shape_list_result(res)
        }
        PATTERN_OP_CIRCULAR => {
            let flags = r.u32().ok_or_else(|| malformed("pattern"))?;
            let count = r.u32().ok_or_else(|| malformed("pattern"))? as usize;
            let origin = r.p3().ok_or_else(|| malformed("pattern"))?;
            let direction = r.p3().ok_or_else(|| malformed("pattern"))?;
            let sweep_val = r.f64().ok_or_else(|| malformed("pattern"))?;
            let opts = CircularPatternOptions {
                axis: PatternLine { origin, direction },
                count,
                sweep: if (flags & PATTERN_CIRCULAR_FLAG_SWEEP) != 0 {
                    Some(sweep_val)
                } else {
                    None
                },
            };
            let res = with_brep_shape(handle, |tool| {
                run_counted(|| circular_pattern(tool, &opts))
            })
            .ok_or_else(KernelError::invalid_handle)?;
            finish_shape_list_result(res)
        }
        PATTERN_OP_MIRROR_PAIR => {
            let origin = r.p3().ok_or_else(|| malformed("pattern"))?;
            let direction = r.p3().ok_or_else(|| malformed("pattern"))?;
            let line = PatternLine { origin, direction };
            let res = with_brep_shape(handle, |tool| run_counted(|| mirror_pair(tool, &line)))
                .ok_or_else(KernelError::invalid_handle)?;
            finish_shape_list_result(res)
        }
        PATTERN_OP_APPLY => {
            let op_tag = r.u32().ok_or_else(|| malformed("pattern"))?;
            let op = decode_boolean_op(op_tag)?;
            let tool_count = r.u32().ok_or_else(|| malformed("pattern"))? as usize;
            let tool_handles = r.u64_vec(tool_count).ok_or_else(|| malformed("pattern"))?;
            let mut tools = Vec::with_capacity(tool_handles.len());
            for th in tool_handles {
                let cloned =
                    with_brep_shape(th, Clone::clone).ok_or_else(KernelError::invalid_handle)?;
                tools.push(cloned);
            }
            let res = with_brep_shape(handle, |base| {
                run_counted(|| apply_pattern(base, &tools, op))
            })
            .ok_or_else(KernelError::invalid_handle)?;
            finish_shape_result(res)
        }
        _ => Err(KernelError::invalid_value("op_id", "unknown pattern op")),
    }
}

/// Pattern tools (`0=linear_pattern`, `1=circular_pattern`, `2=mirror_pair`, `3=apply_pattern`).
#[no_mangle]
pub extern "C" fn mk_brep_op_pattern(
    op_id: u32,
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    finish_status(run_pattern(op_id, handle, unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

// ---- 2. Feature Builders & Surface Geometry -----------------------------------------------

fn run_fillet_build(op_id: u32, bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let hdr = read_common_tol_label(&mut r).ok_or_else(|| malformed("fillet_build"))?;
    let res = match op_id {
        FILLET_BUILD_OP_BOX => {
            let size = r.p3().ok_or_else(|| malformed("fillet_box"))?;
            let radius = r.f64().ok_or_else(|| malformed("fillet_box"))?;
            let opts = FilletBoxOptions {
                size,
                radius,
                label: hdr.label,
                tol: hdr.tol,
                max_tol: hdr.max_tol,
            };
            run_counted(|| fillet_box(&opts))
        }
        FILLET_BUILD_OP_CYLINDER => {
            let radius = r.f64().ok_or_else(|| malformed("fillet_cylinder"))?;
            let height = r.f64().ok_or_else(|| malformed("fillet_cylinder"))?;
            let fillet = r.f64().ok_or_else(|| malformed("fillet_cylinder"))?;
            let opts = FilletCylinderOptions {
                radius,
                height,
                fillet,
                label: hdr.label,
                tol: hdr.tol,
                max_tol: hdr.max_tol,
            };
            run_counted(|| fillet_cylinder(&opts))
        }
        FILLET_BUILD_OP_PRISM => {
            let height = r.f64().ok_or_else(|| malformed("fillet_prism"))?;
            let profile_len = r.u32().ok_or_else(|| malformed("fillet_prism"))? as usize;
            let radii_len = r.u32().ok_or_else(|| malformed("fillet_prism"))? as usize;
            let profile = r
                .p2_vec(profile_len)
                .ok_or_else(|| malformed("fillet_prism"))?;
            let radii = r
                .f64_vec(radii_len)
                .ok_or_else(|| malformed("fillet_prism"))?;
            let opts = FilletPrismOptions {
                profile,
                height,
                radii,
                label: hdr.label,
                tol: hdr.tol,
                max_tol: hdr.max_tol,
            };
            run_counted(|| fillet_prism(&opts))
        }
        _ => return Err(KernelError::invalid_value("op_id", "unknown fillet build op")),
    };
    finish_shape_result(res)
}

/// Closed-form filleted solid builders (`0=fillet_box`, `1=fillet_cylinder`, `2=fillet_prism`).
#[no_mangle]
pub extern "C" fn mk_brep_op_fillet_build(
    op_id: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    finish_status(run_fillet_build(op_id, unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

fn run_edge_blend(op_id: u32, handle: u64, bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    match op_id {
        EDGE_BLEND_OP_FILLET_EDGE => {
            let edge = r.u32().ok_or_else(|| malformed("edge_blend"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("edge_blend"))?;
            let radius = r.f64().ok_or_else(|| malformed("edge_blend"))?;
            let res = with_brep_shape(handle, |shape| {
                run_counted(|| fillet_edge_geometry(shape, edge, radius))
            })
            .ok_or_else(KernelError::invalid_handle)?;
            match res {
                Ok(blend) => Ok((0, encode_edge_blend(&blend))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        EDGE_BLEND_OP_CHAMFER_EDGE => {
            let edge = r.u32().ok_or_else(|| malformed("edge_blend"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("edge_blend"))?;
            let d = r.f64().ok_or_else(|| malformed("edge_blend"))?;
            let res = with_brep_shape(handle, |shape| {
                run_counted(|| chamfer_edge_geometry(shape, edge, d))
            })
            .ok_or_else(KernelError::invalid_handle)?;
            match res {
                Ok(blend) => Ok((0, encode_edge_blend(&blend))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        EDGE_BLEND_OP_FILLET_BETWEEN => {
            let t = r.f64().ok_or_else(|| malformed("edge_blend"))?;
            let radius = r.f64().ok_or_else(|| malformed("edge_blend"))?;
            let tol = r.f64().ok_or_else(|| malformed("edge_blend"))?;
            let edge = read_curve_record(&mut r).ok_or_else(|| malformed("edge_blend"))?;
            let side_a = read_blend_side(&mut r).ok_or_else(|| malformed("edge_blend"))?;
            let side_b = read_blend_side(&mut r).ok_or_else(|| malformed("edge_blend"))?;
            let res = run_counted(|| fillet_between(&edge, t, &side_a, &side_b, radius, tol));
            match res {
                Ok(blend) => Ok((0, encode_edge_blend(&blend))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        EDGE_BLEND_OP_CHAMFER_BETWEEN => {
            let t = r.f64().ok_or_else(|| malformed("edge_blend"))?;
            let d = r.f64().ok_or_else(|| malformed("edge_blend"))?;
            let tol = r.f64().ok_or_else(|| malformed("edge_blend"))?;
            let edge = read_curve_record(&mut r).ok_or_else(|| malformed("edge_blend"))?;
            let side_a = read_blend_side(&mut r).ok_or_else(|| malformed("edge_blend"))?;
            let side_b = read_blend_side(&mut r).ok_or_else(|| malformed("edge_blend"))?;
            let res = run_counted(|| chamfer_between(&edge, t, &side_a, &side_b, d, tol));
            match res {
                Ok(blend) => Ok((0, encode_edge_blend(&blend))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        EDGE_BLEND_OP_SECTION_OF => {
            let t = r.f64().ok_or_else(|| malformed("edge_blend"))?;
            let edge = read_curve_record(&mut r).ok_or_else(|| malformed("edge_blend"))?;
            let side_a = read_blend_side(&mut r).ok_or_else(|| malformed("edge_blend"))?;
            let side_b = read_blend_side(&mut r).ok_or_else(|| malformed("edge_blend"))?;
            let res = run_counted(|| section_of(&edge, t, &side_a, &side_b));
            match res {
                Ok(sec) => {
                    let mut w = BinWriter::with_capacity(256);
                    write_blend_section(&mut w, &sec);
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        EDGE_BLEND_OP_OFFSET_SURFACE => {
            let reversed = r.u32().ok_or_else(|| malformed("offset_surface"))? != 0;
            let _pad = r.u32().ok_or_else(|| malformed("offset_surface"))?;
            let d = r.f64().ok_or_else(|| malformed("offset_surface"))?;
            let surface = read_surface_record(&mut r).ok_or_else(|| malformed("offset_surface"))?;
            let res = run_counted(|| offset_surface(&surface, d, reversed));
            match res {
                Ok(out) => {
                    let mut w = BinWriter::with_capacity(128);
                    write_surface_record(&mut w, &out);
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        _ => Err(KernelError::invalid_value("op_id", "unknown edge blend op")),
    }
}

/// Edge blend, section extraction, and analytic surface offset:
/// `0=fillet_edge_geometry`, `1=chamfer_edge_geometry`, `2=fillet_between`,
/// `3=chamfer_between`, `4=section_of`, `5=offset_surface`.
#[no_mangle]
pub extern "C" fn mk_brep_op_edge_blend(
    op_id: u32,
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    finish_status(run_edge_blend(op_id, handle, unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

// ---- Solid Feature Helpers ----------------------------------------------------------------

fn handle_drafted_prism(r: &mut BinReader<'_>) -> Result<(i32, Vec<u8>), KernelError> {
    let hdr = read_common_tol_label(r).ok_or_else(|| malformed("drafted_prism"))?;
    let height = r.f64().ok_or_else(|| malformed("drafted_prism"))?;
    let angle = r.f64().ok_or_else(|| malformed("drafted_prism"))?;
    let profile_len = r.u32().ok_or_else(|| malformed("drafted_prism"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("drafted_prism"))?;
    let profile = r
        .p2_vec(profile_len)
        .ok_or_else(|| malformed("drafted_prism"))?;
    let opts = DraftedPrismOptions {
        profile,
        height,
        angle,
        tol: hdr.tol,
        max_tol: hdr.max_tol,
        label: hdr.label,
    };
    finish_shape_result(run_counted(|| drafted_prism(&opts)))
}

fn handle_revolve_shell(r: &mut BinReader<'_>) -> Result<(i32, Vec<u8>), KernelError> {
    let flags = r.u32().ok_or_else(|| malformed("revolve_shell"))?;
    let label_len = r.u32().ok_or_else(|| malformed("revolve_shell"))? as usize;
    let role_len = r.u32().ok_or_else(|| malformed("revolve_shell"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("revolve_shell"))?;
    let tol_val = r.f64().ok_or_else(|| malformed("revolve_shell"))?;
    let max_tol_val = r.f64().ok_or_else(|| malformed("revolve_shell"))?;
    let frame = if (flags & SHELL_FLAG_FRAME) != 0 {
        Some(r.frame().ok_or_else(|| malformed("revolve_shell"))?)
    } else {
        None
    };
    let label = if (flags & SHELL_FLAG_LABEL) != 0 {
        Some(r.utf8(label_len).ok_or_else(|| malformed("revolve_shell"))?)
    } else {
        if label_len != 0 {
            r.take(label_len).ok_or_else(|| malformed("revolve_shell"))?;
        }
        None
    };
    let role = if (flags & SHELL_FLAG_ROLE) != 0 {
        Some(r.utf8(role_len).ok_or_else(|| malformed("revolve_shell"))?)
    } else {
        if role_len != 0 {
            r.take(role_len).ok_or_else(|| malformed("revolve_shell"))?;
        }
        None
    };
    r.align8().ok_or_else(|| malformed("revolve_shell"))?;
    let thickness = r.f64().ok_or_else(|| malformed("revolve_shell"))?;
    let profile_len = r.u32().ok_or_else(|| malformed("revolve_shell"))? as usize;
    let _pad2 = r.u32().ok_or_else(|| malformed("revolve_shell"))?;
    let profile = r
        .p2_vec(profile_len)
        .ok_or_else(|| malformed("revolve_shell"))?;
    let opts = RevolveShellOptions {
        profile,
        thickness,
        tol: if (flags & SHELL_FLAG_TOL) != 0 {
            Some(tol_val)
        } else {
            None
        },
        max_tol: if (flags & SHELL_FLAG_MAX_TOL) != 0 {
            Some(max_tol_val)
        } else {
            None
        },
        frame,
        label,
        role,
    };
    finish_shape_result(run_counted(|| revolve_shell(&opts)))
}

fn handle_pipe_elbow(r: &mut BinReader<'_>) -> Result<(i32, Vec<u8>), KernelError> {
    let hdr = read_common_tol_label(r).ok_or_else(|| malformed("pipe_elbow"))?;
    let bend = r.f64().ok_or_else(|| malformed("pipe_elbow"))?;
    let outer = r.f64().ok_or_else(|| malformed("pipe_elbow"))?;
    let inner = r.f64().ok_or_else(|| malformed("pipe_elbow"))?;
    let leg = r.f64().ok_or_else(|| malformed("pipe_elbow"))?;
    let opts = PipeElbowOptions {
        bend,
        outer,
        inner,
        leg,
        tol: hdr.tol,
        max_tol: hdr.max_tol,
        label: hdr.label,
    };
    finish_shape_result(run_counted(|| pipe_elbow(&opts)))
}

fn handle_tub(r: &mut BinReader<'_>) -> Result<(i32, Vec<u8>), KernelError> {
    let hdr = read_common_tol_label(r).ok_or_else(|| malformed("tub"))?;
    let outer = [
        r.f64().ok_or_else(|| malformed("tub"))?,
        r.f64().ok_or_else(|| malformed("tub"))?,
        r.f64().ok_or_else(|| malformed("tub"))?,
        r.f64().ok_or_else(|| malformed("tub"))?,
    ];
    let height = r.f64().ok_or_else(|| malformed("tub"))?;
    let walls = [
        r.f64().ok_or_else(|| malformed("tub"))?,
        r.f64().ok_or_else(|| malformed("tub"))?,
        r.f64().ok_or_else(|| malformed("tub"))?,
        r.f64().ok_or_else(|| malformed("tub"))?,
    ];
    let floor = r.f64().ok_or_else(|| malformed("tub"))?;
    let opts = TubOptions {
        outer,
        height,
        walls,
        floor,
        tol: hdr.tol,
        max_tol: hdr.max_tol,
        label: hdr.label,
    };
    finish_shape_result(run_counted(|| tub(&opts)))
}

fn handle_loft(r: &mut BinReader<'_>) -> Result<(i32, Vec<u8>), KernelError> {
    let flags = r.u32().ok_or_else(|| malformed("loft"))?;
    let mode_val = r.u32().ok_or_else(|| malformed("loft"))?;
    let samples_val = r.u32().ok_or_else(|| malformed("loft"))? as usize;
    let section_count = r.u32().ok_or_else(|| malformed("loft"))? as usize;
    let label_len = r.u32().ok_or_else(|| malformed("loft"))? as usize;
    let role_len = r.u32().ok_or_else(|| malformed("loft"))? as usize;
    let tol_val = r.f64().ok_or_else(|| malformed("loft"))?;
    let max_tol_val = r.f64().ok_or_else(|| malformed("loft"))?;
    let label = if (flags & LOFT_FLAG_LABEL) != 0 {
        Some(r.utf8(label_len).ok_or_else(|| malformed("loft"))?)
    } else {
        if label_len != 0 {
            r.take(label_len).ok_or_else(|| malformed("loft"))?;
        }
        None
    };
    let role = if (flags & LOFT_FLAG_ROLE) != 0 {
        Some(r.utf8(role_len).ok_or_else(|| malformed("loft"))?)
    } else {
        if role_len != 0 {
            r.take(role_len).ok_or_else(|| malformed("loft"))?;
        }
        None
    };
    r.align8().ok_or_else(|| malformed("loft"))?;

    let mode = if (flags & LOFT_FLAG_MODE) != 0 {
        Some(match mode_val {
            0 => LoftMode::Ruled,
            1 => LoftMode::Smooth,
            _ => return Err(malformed("loft")),
        })
    } else {
        None
    };

    let mut sections = Vec::with_capacity(section_count.min(r.remaining() / 104));
    for _ in 0..section_count {
        let frame = r.frame().ok_or_else(|| malformed("loft"))?;
        let profile_len = r.u32().ok_or_else(|| malformed("loft"))? as usize;
        let hole_count = r.u32().ok_or_else(|| malformed("loft"))? as usize;
        let profile = r.p2_vec(profile_len).ok_or_else(|| malformed("loft"))?;
        let holes = read_hole_rings_2d(r, hole_count).ok_or_else(|| malformed("loft"))?;
        sections.push(LoftSection {
            profile,
            holes,
            frame,
        });
    }

    let opts = LoftOptions {
        sections,
        mode,
        samples: if (flags & LOFT_FLAG_SAMPLES) != 0 {
            Some(samples_val)
        } else {
            None
        },
        tol: if (flags & LOFT_FLAG_TOL) != 0 {
            Some(tol_val)
        } else {
            None
        },
        max_tol: if (flags & LOFT_FLAG_MAX_TOL) != 0 {
            Some(max_tol_val)
        } else {
            None
        },
        label,
        role,
    };
    finish_shape_result(run_counted(|| loft(&opts)))
}

fn handle_sweep(r: &mut BinReader<'_>) -> Result<(i32, Vec<u8>), KernelError> {
    let flags = r.u32().ok_or_else(|| malformed("sweep"))?;
    let stations_val = r.u32().ok_or_else(|| malformed("sweep"))? as usize;
    let label_len = r.u32().ok_or_else(|| malformed("sweep"))? as usize;
    let role_len = r.u32().ok_or_else(|| malformed("sweep"))? as usize;
    let tol_val = r.f64().ok_or_else(|| malformed("sweep"))?;
    let max_tol_val = r.f64().ok_or_else(|| malformed("sweep"))?;
    let range_val = [
        r.f64().ok_or_else(|| malformed("sweep"))?,
        r.f64().ok_or_else(|| malformed("sweep"))?,
    ];
    let fit_tol_val = r.f64().ok_or_else(|| malformed("sweep"))?;
    let twist_val = r.f64().ok_or_else(|| malformed("sweep"))?;
    let x_hint_val = r.p3().ok_or_else(|| malformed("sweep"))?;
    let label = if (flags & SWEEP_FLAG_LABEL) != 0 {
        Some(r.utf8(label_len).ok_or_else(|| malformed("sweep"))?)
    } else {
        if label_len != 0 {
            r.take(label_len).ok_or_else(|| malformed("sweep"))?;
        }
        None
    };
    let role = if (flags & SWEEP_FLAG_ROLE) != 0 {
        Some(r.utf8(role_len).ok_or_else(|| malformed("sweep"))?)
    } else {
        if role_len != 0 {
            r.take(role_len).ok_or_else(|| malformed("sweep"))?;
        }
        None
    };
    r.align8().ok_or_else(|| malformed("sweep"))?;

    let path = read_curve_record(r).ok_or_else(|| malformed("sweep"))?;
    let profile_len = r.u32().ok_or_else(|| malformed("sweep"))? as usize;
    let hole_count = r.u32().ok_or_else(|| malformed("sweep"))? as usize;
    let profile = r.p2_vec(profile_len).ok_or_else(|| malformed("sweep"))?;
    let holes = read_hole_rings_2d(r, hole_count).ok_or_else(|| malformed("sweep"))?;

    let opts = SweepOptions {
        profile,
        holes,
        path,
        range: if (flags & SWEEP_FLAG_RANGE) != 0 {
            Some(range_val)
        } else {
            None
        },
        stations: if (flags & SWEEP_FLAG_STATIONS) != 0 {
            Some(stations_val)
        } else {
            None
        },
        fit_tolerance: if (flags & SWEEP_FLAG_FIT_TOL) != 0 {
            Some(fit_tol_val)
        } else {
            None
        },
        twist: if (flags & SWEEP_FLAG_TWIST) != 0 {
            Some(twist_val)
        } else {
            None
        },
        x_hint: if (flags & SWEEP_FLAG_X_HINT) != 0 {
            Some(x_hint_val)
        } else {
            None
        },
        tol: if (flags & SWEEP_FLAG_TOL) != 0 {
            Some(tol_val)
        } else {
            None
        },
        max_tol: if (flags & SWEEP_FLAG_MAX_TOL) != 0 {
            Some(max_tol_val)
        } else {
            None
        },
        label,
        role,
    };
    finish_shape_result(run_counted(|| sweep(&opts)))
}

fn handle_revolve_profile(r: &mut BinReader<'_>) -> Result<(i32, Vec<u8>), KernelError> {
    let flags = r.u32().ok_or_else(|| malformed("revolve_profile"))?;
    let seg_count = r.u32().ok_or_else(|| malformed("revolve_profile"))? as usize;
    let label_len = r.u32().ok_or_else(|| malformed("revolve_profile"))? as usize;
    let role_len = r.u32().ok_or_else(|| malformed("revolve_profile"))? as usize;
    let tol_val = r.f64().ok_or_else(|| malformed("revolve_profile"))?;
    let max_tol_val = r.f64().ok_or_else(|| malformed("revolve_profile"))?;
    let angle_val = r.f64().ok_or_else(|| malformed("revolve_profile"))?;
    let start = r.p2().ok_or_else(|| malformed("revolve_profile"))?;
    let frame = if (flags & REVOLVE_PROF_FLAG_FRAME) != 0 {
        Some(r.frame().ok_or_else(|| malformed("revolve_profile"))?)
    } else {
        None
    };
    let label = if (flags & REVOLVE_PROF_FLAG_LABEL) != 0 {
        Some(
            r.utf8(label_len)
                .ok_or_else(|| malformed("revolve_profile"))?,
        )
    } else {
        if label_len != 0 {
            r.take(label_len)
                .ok_or_else(|| malformed("revolve_profile"))?;
        }
        None
    };
    let role = if (flags & REVOLVE_PROF_FLAG_ROLE) != 0 {
        Some(
            r.utf8(role_len)
                .ok_or_else(|| malformed("revolve_profile"))?,
        )
    } else {
        if role_len != 0 {
            r.take(role_len)
                .ok_or_else(|| malformed("revolve_profile"))?;
        }
        None
    };
    r.align8().ok_or_else(|| malformed("revolve_profile"))?;

    let mut segments = Vec::with_capacity(seg_count.min(r.remaining() / 24));
    for _ in 0..seg_count {
        let tag = r.u32().ok_or_else(|| malformed("revolve_profile"))?;
        let sflags = r.u32().ok_or_else(|| malformed("revolve_profile"))?;
        let to = r.p2().ok_or_else(|| malformed("revolve_profile"))?;
        match tag {
            0 => segments.push(ProfileSegment::Line { to }),
            1 => {
                let center = r.p2().ok_or_else(|| malformed("revolve_profile"))?;
                let ccw = if (sflags & 1) != 0 {
                    Some((sflags & 2) != 0)
                } else {
                    None
                };
                segments.push(ProfileSegment::Arc { to, center, ccw });
            }
            2 => {
                let degree = r.u32().ok_or_else(|| malformed("revolve_profile"))? as usize;
                let point_count = r.u32().ok_or_else(|| malformed("revolve_profile"))? as usize;
                let knot_count = r.u32().ok_or_else(|| malformed("revolve_profile"))? as usize;
                let _pad = r.u32().ok_or_else(|| malformed("revolve_profile"))?;
                let curve =
                    read_nurbs_curve_body(r, degree, (sflags & 1) != 0, point_count, knot_count)
                        .ok_or_else(|| malformed("revolve_profile"))?;
                segments.push(ProfileSegment::Nurbs { to, curve });
            }
            _ => return Err(malformed("revolve_profile")),
        }
    }

    let opts = RevolveProfileOptions {
        start,
        segments,
        angle: if (flags & REVOLVE_PROF_FLAG_ANGLE) != 0 {
            Some(angle_val)
        } else {
            None
        },
        frame,
        tol: if (flags & REVOLVE_PROF_FLAG_TOL) != 0 {
            Some(tol_val)
        } else {
            None
        },
        max_tol: if (flags & REVOLVE_PROF_FLAG_MAX_TOL) != 0 {
            Some(max_tol_val)
        } else {
            None
        },
        label,
        role,
    };
    finish_shape_result(run_counted(|| revolve_profile(&opts)))
}

fn handle_rail_shell(r: &mut BinReader<'_>) -> Result<(i32, Vec<u8>), KernelError> {
    let flags = r.u32().ok_or_else(|| malformed("rail_shell"))?;
    let path_degree = r.u32().ok_or_else(|| malformed("rail_shell"))? as usize;
    let station_count = r.u32().ok_or_else(|| malformed("rail_shell"))? as usize;
    let ring_count = r.u32().ok_or_else(|| malformed("rail_shell"))? as usize;
    let label_len = r.u32().ok_or_else(|| malformed("rail_shell"))? as usize;
    let role_len = r.u32().ok_or_else(|| malformed("rail_shell"))? as usize;
    let size = r.f64().ok_or_else(|| malformed("rail_shell"))?;
    let tol_val = r.f64().ok_or_else(|| malformed("rail_shell"))?;
    let max_tol_val = r.f64().ok_or_else(|| malformed("rail_shell"))?;
    let start_frame = r.frame().ok_or_else(|| malformed("rail_shell"))?;
    let end_frame = r.frame().ok_or_else(|| malformed("rail_shell"))?;
    let label = r.utf8(label_len).ok_or_else(|| malformed("rail_shell"))?;
    let role = if (flags & RAIL_FLAG_ROLE) != 0 {
        Some(r.utf8(role_len).ok_or_else(|| malformed("rail_shell"))?)
    } else {
        if role_len != 0 {
            r.take(role_len).ok_or_else(|| malformed("rail_shell"))?;
        }
        None
    };
    r.align8().ok_or_else(|| malformed("rail_shell"))?;

    let station_params = r
        .f64_vec(station_count)
        .ok_or_else(|| malformed("rail_shell"))?;
    let mut station_profiles = Vec::with_capacity(station_count.min(r.remaining() / 8));
    for _ in 0..station_count {
        let mut rings = Vec::with_capacity(ring_count.min(r.remaining() / 8));
        for _ in 0..ring_count {
            let pt_count = r.u32().ok_or_else(|| malformed("rail_shell"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("rail_shell"))?;
            rings.push(r.p3_vec(pt_count).ok_or_else(|| malformed("rail_shell"))?);
        }
        station_profiles.push(rings);
    }

    if station_count < 2 || ring_count == 0 {
        return finish_shape_result(brep_fail(
            BrepDetailCode::BadArgument,
            "at least two stations and one ring",
            None,
        ));
    }
    let ring_sizes: Vec<usize> = station_profiles[0].iter().map(Vec::len).collect();
    if ring_sizes.iter().any(|&n| n < 3)
        || station_profiles.iter().any(|st| {
            st.len() != ring_count
                || st
                    .iter()
                    .enumerate()
                    .any(|(ri, ring)| ring.len() != ring_sizes[ri])
        })
    {
        return finish_shape_result(brep_fail(
            BrepDetailCode::BadArgument,
            "matching polygon rings of at least 3 vertices at every station",
            None,
        ));
    }

    let tol_opts = ToleranceOptions {
        tol: if (flags & RAIL_FLAG_TOL) != 0 {
            Some(tol_val)
        } else {
            None
        },
        max_tol: if (flags & RAIL_FLAG_MAX_TOL) != 0 {
            Some(max_tol_val)
        } else {
            None
        },
    };
    let asm = match ShapeAssembler::create(size, tol_opts) {
        Ok(a) => a,
        Err(be) => return Ok((1, serialize_bevel_err(&be))),
    };
    let input = RailShellInput {
        asm,
        station_profiles,
        start_frame,
        end_frame,
        station_params,
        path_degree,
        closed: (flags & RAIL_FLAG_CLOSED) != 0,
        label,
        role,
    };
    finish_shape_result(run_counted(|| build_rail_shell(input)))
}

fn handle_ring_trim_curve(r: &mut BinReader<'_>) -> Result<(i32, Vec<u8>), KernelError> {
    let radius = r.f64().ok_or_else(|| malformed("ring_trim_curve"))?;
    let tol = r.f64().ok_or_else(|| malformed("ring_trim_curve"))?;
    let v = r.f64().ok_or_else(|| malformed("ring_trim_curve"))?;
    match run_counted(|| ring_trim_curve(radius, tol, v)) {
        Ok(curve) => {
            let mut w = BinWriter::with_capacity(256);
            write_nurbs_curve_standalone(&mut w, &curve);
            Ok((0, w.finish()))
        }
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn handle_fit_ring_u_curve(r: &mut BinReader<'_>) -> Result<(i32, Vec<u8>), KernelError> {
    let subdivisions = r.u32().ok_or_else(|| malformed("fit_ring_u_curve"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("fit_ring_u_curve"))?;
    let fit = run_counted(|| fit_ring_u_curve(subdivisions));
    let mut w = BinWriter::with_capacity(256);
    match fit {
        Some(curve) => {
            w.push_u32(1);
            w.push_u32(0);
            write_nurbs_curve_standalone(&mut w, &curve);
        }
        None => {
            w.push_u32(0);
            w.push_u32(0);
        }
    }
    Ok((0, w.finish()))
}

fn run_solid_feature(op_id: u32, bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    match op_id {
        SOLID_OP_DRAFTED_PRISM => handle_drafted_prism(&mut r),
        SOLID_OP_REVOLVE_SHELL => handle_revolve_shell(&mut r),
        SOLID_OP_PIPE_ELBOW => handle_pipe_elbow(&mut r),
        SOLID_OP_TUB => handle_tub(&mut r),
        SOLID_OP_LOFT => handle_loft(&mut r),
        SOLID_OP_SWEEP => handle_sweep(&mut r),
        SOLID_OP_REVOLVE_PROFILE => handle_revolve_profile(&mut r),
        SOLID_OP_RAIL_SHELL => handle_rail_shell(&mut r),
        SOLID_OP_RING_TRIM_CURVE => handle_ring_trim_curve(&mut r),
        SOLID_OP_FIT_RING_U_CURVE => handle_fit_ring_u_curve(&mut r),
        _ => Err(KernelError::invalid_value(
            "op_id",
            "unknown solid feature op",
        )),
    }
}

/// Solid feature & curve-fit builders:
/// `0=drafted_prism`, `1=revolve_shell`, `2=pipe_elbow`, `3=tub`, `4=loft`, `5=sweep`,
/// `6=revolve_profile`, `7=build_rail_shell`, `8=ring_trim_curve`, `9=fit_ring_u_curve`.
#[no_mangle]
pub extern "C" fn mk_brep_op_solid_feature(
    op_id: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    finish_status(run_solid_feature(op_id, unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

// ---- 3. CDT, Tessellation & Collider Fit --------------------------------------------------

fn run_cdt(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let point_count = r.u32().ok_or_else(|| malformed("cdt"))? as usize;
    let ring_count = r.u32().ok_or_else(|| malformed("cdt"))? as usize;
    let points = r.p2_vec(point_count).ok_or_else(|| malformed("cdt"))?;
    let mut rings = Vec::with_capacity(ring_count.min(r.remaining() / 4));
    for _ in 0..ring_count {
        let len = r.u32().ok_or_else(|| malformed("cdt"))? as usize;
        let raw = r.u32_vec(len).ok_or_else(|| malformed("cdt"))?;
        let mut ring = Vec::with_capacity(len);
        for idx in raw {
            let u = idx as usize;
            if u >= point_count {
                return Err(KernelError::invalid_value(
                    "rings",
                    "ring vertex index out of bounds",
                ));
            }
            ring.push(u);
        }
        rings.push(ring);
    }
    if points.is_empty() {
        let mut w = BinWriter::with_capacity(8);
        w.push_u32(0);
        w.push_u32(0);
        return Ok((0, w.finish()));
    }
    match run_counted(|| triangulate_rings(&points, &rings)) {
        Ok(cdt) => {
            let tris = cdt.triangles();
            let mut w = BinWriter::with_capacity(8 + tris.len() * 12);
            w.push_u32(tris.len() as u32);
            w.push_u32(0);
            for [a, b, c] in tris {
                w.push_u32(a as u32);
                w.push_u32(b as u32);
                w.push_u32(c as u32);
            }
            Ok((0, w.finish()))
        }
        Err(err) => {
            let json = format!(
                "{{\"code\":\"model-partial\",\"message\":\"constrained Delaunay triangulation\",\"expected\":\"constrained Delaunay triangulation\",\"detail\":{{\"reason\":{},\"at\":{}}},\"hint\":null}}",
                json_escape(err.reason.as_str()),
                err.at
            );
            Ok((1, json.into_bytes()))
        }
    }
}

/// Constrained Delaunay triangulation of 2D point rings (`triangulate_rings`).
#[no_mangle]
pub extern "C" fn mk_brep_op_cdt(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_status(run_cdt(unsafe { read_bytes(payload_ptr, payload_len) }))
}

fn run_triangulate_trimmed(bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(bytes);
    let flags = r.u32().ok_or_else(|| malformed("triangulate_trimmed"))?;
    let max_points = r.u32().ok_or_else(|| malformed("triangulate_trimmed"))? as usize;
    let ring_count = r.u32().ok_or_else(|| malformed("triangulate_trimmed"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("triangulate_trimmed"))?;
    let angle = r.f64().ok_or_else(|| malformed("triangulate_trimmed"))?;
    let chord_val = r.f64().ok_or_else(|| malformed("triangulate_trimmed"))?;
    let min_angle_val = r.f64().ok_or_else(|| malformed("triangulate_trimmed"))?;
    let spacing_val = r.f64().ok_or_else(|| malformed("triangulate_trimmed"))?;
    let surface = read_surface_record(&mut r).ok_or_else(|| malformed("triangulate_trimmed"))?;

    let mut rings = Vec::with_capacity(ring_count.min(r.remaining() / 8));
    for _ in 0..ring_count {
        let uv_len = r.u32().ok_or_else(|| malformed("triangulate_trimmed"))? as usize;
        let ids_len = r.u32().ok_or_else(|| malformed("triangulate_trimmed"))? as usize;
        let uv = r
            .p2_vec(uv_len)
            .ok_or_else(|| malformed("triangulate_trimmed"))?;
        let ids = r
            .i32_vec(ids_len)
            .ok_or_else(|| malformed("triangulate_trimmed"))?;
        r.align8().ok_or_else(|| malformed("triangulate_trimmed"))?;
        rings.push(TrimRing { uv, ids });
    }

    let opts = TrimmedOptions {
        angle,
        chord: if (flags & TRIMMED_FLAG_CHORD) != 0 {
            Some(chord_val)
        } else {
            None
        },
        max_points,
        min_angle: if (flags & TRIMMED_FLAG_MIN_ANGLE) != 0 {
            Some(min_angle_val)
        } else {
            None
        },
        spacing: if (flags & TRIMMED_FLAG_SPACING) != 0 {
            Some(spacing_val)
        } else {
            None
        },
    };

    match run_counted(|| triangulate_trimmed(&surface, &rings, opts)) {
        Ok(tri) => {
            let mut w =
                BinWriter::with_capacity(8 + tri.interior.len() * 16 + tri.triangles.len() * 12);
            w.push_u32(tri.interior.len() as u32);
            w.push_u32(tri.triangles.len() as u32);
            for p in tri.interior {
                w.push_p2(p);
            }
            for [a, b, c] in tri.triangles {
                w.push_u32(a as u32);
                w.push_u32(b as u32);
                w.push_u32(c as u32);
            }
            Ok((0, w.finish()))
        }
        Err(failure) => {
            let json = format!(
                "{{\"code\":\"model-partial\",\"message\":\"trimmed face triangulation\",\"expected\":\"trimmed face triangulation\",\"detail\":{{{}}},\"hint\":null}}",
                failure.detail_json_fields()
            );
            Ok((1, json.into_bytes()))
        }
    }
}

/// Anisotropic metric CDT refinement of a trimmed curved face (`triangulate_trimmed`).
#[no_mangle]
pub extern "C" fn mk_brep_op_triangulate_trimmed(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_status(run_triangulate_trimmed(unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

fn decode_tessellate_options(bytes: &[u8]) -> Result<TessellateOptions, KernelError> {
    if bytes.is_empty() {
        return Ok(TessellateOptions::default());
    }
    let mut r = BinReader::new(bytes);
    let flags = r.u32().ok_or_else(|| malformed("tessellate"))?;
    let zone_count = r.u32().ok_or_else(|| malformed("tessellate"))? as usize;
    let angle_val = r.f64().ok_or_else(|| malformed("tessellate"))?;
    let chord_val = r.f64().ok_or_else(|| malformed("tessellate"))?;
    let crease_val = r.f64().ok_or_else(|| malformed("tessellate"))?;
    let gutter_val = r.f64().ok_or_else(|| malformed("tessellate"))?;
    let mut zones = BTreeMap::new();
    for _ in 0..zone_count {
        let role_len = r.u32().ok_or_else(|| malformed("tessellate"))? as usize;
        let ci = r.i32().ok_or_else(|| malformed("tessellate"))?;
        let cj = r.i32().ok_or_else(|| malformed("tessellate"))?;
        let _pad = r.u32().ok_or_else(|| malformed("tessellate"))?;
        let role = r.utf8(role_len).ok_or_else(|| malformed("tessellate"))?;
        r.align8().ok_or_else(|| malformed("tessellate"))?;
        zones.insert(role, [ci, cj]);
    }
    let uv = if (flags & TESS_FLAG_UV) != 0 {
        Some(UvOptions {
            zones,
            gutter: if (flags & TESS_FLAG_UV_GUTTER) != 0 {
                Some(gutter_val)
            } else {
                None
            },
        })
    } else {
        None
    };
    Ok(TessellateOptions {
        angle: if (flags & TESS_FLAG_ANGLE) != 0 {
            Some(angle_val)
        } else {
            None
        },
        chord: if (flags & TESS_FLAG_CHORD) != 0 {
            Some(chord_val)
        } else {
            None
        },
        crease: if (flags & TESS_FLAG_CREASE) != 0 {
            Some(crease_val)
        } else {
            None
        },
        uv,
    })
}

fn encode_tessellate_output(sampled_mesh: SampledMesh, include_sampled: bool) -> Vec<u8> {
    let names = FxemNames::from_mesh(&sampled_mesh.mesh);
    if !include_sampled {
        let fxem = encode_fxem_dense(&sampled_mesh.mesh, &names);
        let mut w = BinWriter::with_capacity(16 + fxem.len());
        w.push_u32(fxem.len() as u32);
        w.push_u32(0);
        w.push_u32(0);
        w.push_u32(0);
        w.push_bytes(&fxem);
        return w.finish();
    }

    let is_dense = sampled_mesh.mesh.free_vertices.is_empty()
        && sampled_mesh.mesh.free_edges.is_empty()
        && sampled_mesh.mesh.free_faces.is_empty();
    if is_dense {
        // Preserve insertion vertex/face order matching TS `tessellate`, keeping `samples` and
        // `owner` 1:1 with the dense FXEM snapshot (rigid transforms preserve vertex/face indices).
        let fxem = encode_fxem_dense(&sampled_mesh.mesh, &names);
        let owner_len = sampled_mesh.owner.len();
        let sample_entry_count = sampled_mesh.samples.len();
        let mut w =
            BinWriter::with_capacity(16 + fxem.len() + 8 + owner_len * 4 + sample_entry_count * 16);
        w.push_u32(fxem.len() as u32);
        w.push_u32(sample_entry_count as u32);
        w.push_u32(owner_len as u32);
        w.push_u32(1);
        w.push_bytes(&fxem);
        w.pad8();

        for (&edge_id, verts) in &sampled_mesh.samples {
            w.push_u32(edge_id as u32);
            w.push_u32(verts.len() as u32);
            for &v in verts {
                w.push_i32(v);
            }
        }
        for &brep_face in &sampled_mesh.owner {
            w.push_u32(brep_face as u32);
        }
        return w.finish();
    }

    // Fallback when free lists are non-empty: compact once explicitly so `samples` (vertex IDs)
    // and `owner` (face IDs) stay 100% aligned with the canonical FXEM v1 snapshot emitted below.
    let compacted = compact_edit_mesh_with_names(
        &sampled_mesh.mesh,
        &names.tags,
        &names.labels,
        &names.roles,
        &names.materials,
    );
    let mut old_to_new_v = vec![NONE; sampled_mesh.mesh.vertex_high_water as usize];
    for (new_h, &old_h) in compacted.corner_map.iter().enumerate() {
        if old_h != u32::MAX {
            let old_v = sampled_mesh.mesh.h_vert[old_h as usize];
            let new_v = compacted.mesh.h_vert[new_h];
            if old_v >= 0 && (old_v as usize) < old_to_new_v.len() {
                old_to_new_v[old_v as usize] = new_v;
            }
        }
    }

    let compacted_names = FxemNames::from_mesh(&compacted.mesh);
    let fxem = encode_fxem(&compacted.mesh, &compacted_names);

    let owner_len = compacted.face_map.len();
    let sample_entry_count = sampled_mesh.samples.len();
    let mut w = BinWriter::with_capacity(16 + fxem.len() + 8 + owner_len * 4 + sample_entry_count * 16);
    w.push_u32(fxem.len() as u32);
    w.push_u32(sample_entry_count as u32);
    w.push_u32(owner_len as u32);
    w.push_u32(1);
    w.push_bytes(&fxem);
    w.pad8();

    for (&edge_id, verts) in &sampled_mesh.samples {
        w.push_u32(edge_id as u32);
        w.push_u32(verts.len() as u32);
        for &old_v in verts {
            let mapped = if old_v >= 0 && (old_v as usize) < old_to_new_v.len() {
                old_to_new_v[old_v as usize]
            } else {
                NONE
            };
            w.push_i32(mapped);
        }
    }
    for &old_f in &compacted.face_map {
        let brep_face = sampled_mesh
            .owner
            .get(old_f as usize)
            .copied()
            .unwrap_or(0);
        w.push_u32(brep_face as u32);
    }
    w.finish()
}

fn run_tessellate(
    handle: u64,
    sampled: u32,
    bytes: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let opts = decode_tessellate_options(bytes)?;
    let res = with_brep_shape(handle, |shape| {
        run_counted(|| tessellate_sampled(shape, opts))
    })
    .ok_or_else(KernelError::invalid_handle)?;
    match res {
        Ok(sm) => Ok((0, encode_tessellate_output(sm, sampled != 0))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

/// Watertight exact-to-mesh tessellation emitting canonical FXEM v1 bytes plus optional
/// compacted-ID edge samples and face-owner map (`sampled != 0`).
#[no_mangle]
pub extern "C" fn mk_brep_op_tessellate(
    handle: u64,
    sampled: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    finish_status(run_tessellate(handle, sampled, unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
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

fn dense_sampled_mesh(
    sampled_mesh: SampledMesh,
) -> (
    forgeax_modeling_kernel::mesh::EditMesh,
    BTreeMap<usize, Vec<i32>>,
    Vec<usize>,
) {
    let is_dense = sampled_mesh.mesh.free_vertices.is_empty()
        && sampled_mesh.mesh.free_edges.is_empty()
        && sampled_mesh.mesh.free_faces.is_empty();
    if is_dense {
        return (sampled_mesh.mesh, sampled_mesh.samples, sampled_mesh.owner);
    }
    let names = FxemNames::from_mesh(&sampled_mesh.mesh);
    let compacted = compact_edit_mesh_with_names(
        &sampled_mesh.mesh,
        &names.tags,
        &names.labels,
        &names.roles,
        &names.materials,
    );
    let mut old_to_new_v = vec![NONE; sampled_mesh.mesh.vertex_high_water as usize];
    for (new_h, &old_h) in compacted.corner_map.iter().enumerate() {
        if old_h != u32::MAX {
            let old_v = sampled_mesh.mesh.h_vert[old_h as usize];
            let new_v = compacted.mesh.h_vert[new_h];
            if old_v >= 0 && (old_v as usize) < old_to_new_v.len() {
                old_to_new_v[old_v as usize] = new_v;
            }
        }
    }
    let mut mapped_samples = BTreeMap::new();
    for (edge_id, verts) in sampled_mesh.samples {
        let mapped: Vec<i32> = verts
            .into_iter()
            .map(|old_v| {
                if old_v >= 0 && (old_v as usize) < old_to_new_v.len() {
                    old_to_new_v[old_v as usize]
                } else {
                    NONE
                }
            })
            .collect();
        mapped_samples.insert(edge_id, mapped);
    }
    let mapped_owner: Vec<usize> = compacted
        .face_map
        .iter()
        .map(|&old_f| {
            sampled_mesh
                .owner
                .get(old_f as usize)
                .copied()
                .unwrap_or(0)
        })
        .collect();
    (compacted.mesh, mapped_samples, mapped_owner)
}

fn encode_tessellate_mesh_blob(
    mesh_handle: u64,
    names: &FxemNames,
    samples: &BTreeMap<usize, Vec<i32>>,
    owner: &[usize],
) -> Vec<u8> {
    let mut json = String::with_capacity(256 + owner.len() * 4);
    json.push_str("{\"samples\":[");
    for (i, (&edge_id, verts)) in samples.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        let _ = write!(json, "[{edge_id},[");
        for (j, &v) in verts.iter().enumerate() {
            if j > 0 {
                json.push(',');
            }
            let _ = write!(json, "{v}");
        }
        json.push_str("]]");
    }
    json.push_str("],\"owner\":[");
    for (i, &brep_face) in owner.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        let _ = write!(json, "{brep_face}");
    }
    json.push_str("],\"names\":");
    push_fxem_names_json(&mut json, names);
    json.push('}');

    let jb = json.as_bytes();
    let mut w = BinWriter::with_capacity(12 + jb.len());
    w.push_u64(mesh_handle);
    w.push_u32(jb.len() as u32);
    w.push_bytes(jb);
    w.finish()
}

fn run_tessellate_to_mesh(shape_handle: u64, bytes: &[u8]) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let opts = decode_tessellate_options(bytes)?;
        let res = with_brep_shape(shape_handle, |shape| {
            run_counted(|| tessellate_sampled(shape, opts))
        })
        .ok_or_else(KernelError::invalid_handle)?;
        match res {
            Ok(sm) => {
                let (mesh, samples, owner) = dense_sampled_mesh(sm);
                let names = FxemNames::from_mesh(&mesh);
                let mesh_handle = rt.meshes.insert(mesh).0;
                rt.last_blob = encode_tessellate_mesh_blob(mesh_handle, &names, &samples, &owner);
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                Ok(1)
            }
        }
    })
}

/// Watertight exact-to-mesh tessellation inserting the resulting `EditMesh` directly into the
/// retained mesh arena without FXEM encoding.
///
/// On `0`, `rt.last_blob` holds `[u64 mesh_handle, u32 json_len, utf8 json]` where JSON carries
/// `samples`, `owner`, and `names` (`labels`, `materials`, `tags`, `roles`, `tagWords`).
#[no_mangle]
pub extern "C" fn mk_brep_tessellate_to_mesh(
    shape_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    run_tessellate_to_mesh(shape_handle, unsafe {
        read_bytes(payload_ptr, payload_len)
    })
}

fn encode_collider_fit_report(report: &ColliderFitReport) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(16 + report.candidates.len() * 64);
    w.push_f64(report.shape_volume);
    w.push_u32(report.sample_count as u32);
    w.push_u32(report.candidates.len() as u32);
    for c in &report.candidates {
        match *c {
            ColliderCandidate::Box {
                center,
                half,
                volume_ratio,
                max_deviation,
            } => {
                w.push_u32(0);
                w.push_u32(0);
                w.push_p3(center);
                w.push_p3(half);
                w.push_f64(volume_ratio);
                w.push_f64(max_deviation);
            }
            ColliderCandidate::Sphere {
                center,
                radius,
                volume_ratio,
                max_deviation,
            } => {
                w.push_u32(1);
                w.push_u32(0);
                w.push_p3(center);
                w.push_f64(radius);
                w.push_f64(volume_ratio);
                w.push_f64(max_deviation);
            }
            ColliderCandidate::Capsule {
                center,
                axis,
                radius,
                half_length,
                volume_ratio,
                max_deviation,
            } => {
                w.push_u32(2);
                w.push_u32(axis as u32);
                w.push_p3(center);
                w.push_f64(radius);
                w.push_f64(half_length);
                w.push_f64(volume_ratio);
                w.push_f64(max_deviation);
            }
            ColliderCandidate::ConvexHull {
                faces,
                volume_ratio,
            } => {
                w.push_u32(3);
                w.push_u32(faces as u32);
                w.push_f64(volume_ratio);
            }
        }
    }
    w.finish()
}

fn run_collider_fit(handle: u64, bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let opts = if bytes.is_empty() {
        ColliderFitOptions::default()
    } else {
        let mut r = BinReader::new(bytes);
        let flags = r.u32().ok_or_else(|| malformed("collider_fit"))?;
        let _pad = r.u32().ok_or_else(|| malformed("collider_fit"))?;
        let angle_val = r.f64().ok_or_else(|| malformed("collider_fit"))?;
        let chord_val = r.f64().ok_or_else(|| malformed("collider_fit"))?;
        ColliderFitOptions {
            angle: if (flags & COLLIDER_FLAG_ANGLE) != 0 {
                Some(angle_val)
            } else {
                None
            },
            chord: if (flags & COLLIDER_FLAG_CHORD) != 0 {
                Some(chord_val)
            } else {
                None
            },
        }
    };
    let res = with_brep_shape(handle, |shape| run_counted(|| collider_fit(shape, opts)))
        .ok_or_else(KernelError::invalid_handle)?;
    match res {
        Ok(report) => Ok((0, encode_collider_fit_report(&report))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

/// Fit box, sphere, capsule, and convex-hull collider candidates to a retained B-Rep shape.
#[no_mangle]
pub extern "C" fn mk_brep_op_collider_fit(
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    finish_status(run_collider_fit(handle, unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::mk_brep_free;
    use crate::RT;
    use forgeax_modeling_kernel::brep::build::{
        build_box, build_cylinder, BoxOptions, CylinderOptions,
    };
    use forgeax_modeling_kernel::brep::measure::measure;
    use forgeax_modeling_kernel::brep::surfaces::make_frame;
    use forgeax_modeling_kernel::brep::transform::{transform_shape, Placement, IDENTITY_PLACEMENT};
    use forgeax_modeling_kernel::brep::validate::validate;
    use forgeax_modeling_kernel::brep::vec::{dist3, PI};
    use forgeax_modeling_kernel::brep::wire::decode_fxbr;
    use forgeax_modeling_kernel::uv::fxem::decode_fxem;

    fn last_blob() -> Vec<u8> {
        RT.with(|rt| rt.borrow().last_blob.clone())
    }

    fn unpack_shape_envelope(blob: &[u8]) -> (u64, BrepShape) {
        let mut r = BinReader::new(blob);
        let handle = r.u64().unwrap();
        let fxbr_len = r.u32().unwrap() as usize;
        let _pad = r.u32().unwrap();
        let fxbr = r.take(fxbr_len).unwrap();
        let shape = decode_fxbr(fxbr).unwrap();
        (handle, shape)
    }

    fn write_common_header(w: &mut BinWriter, label: Option<&str>) {
        let mut flags = 0u32;
        let label_bytes = label.map(str::as_bytes).unwrap_or(&[]);
        if label.is_some() {
            flags |= COMMON_FLAG_LABEL;
        }
        w.push_u32(flags);
        w.push_u32(label_bytes.len() as u32);
        w.push_f64(0.0);
        w.push_f64(0.0);
        w.push_bytes(label_bytes);
        w.pad8();
    }

    #[test]
    fn boolean_housing_and_pattern_roundtrip() {
        let bx = build_box(&BoxOptions {
            size: [4.0, 2.0, 1.0],
            ..Default::default()
        })
        .unwrap();
        let cyl = build_cylinder(&CylinderOptions {
            radius: 0.3,
            height: 3.0,
            ..Default::default()
        })
        .unwrap();
        let cyl_placed = transform_shape(
            &cyl,
            &Placement {
                rot: IDENTITY_PLACEMENT.rot,
                t: [0.5, 0.0, 0.5],
            },
        )
        .unwrap();
        let ha = insert_brep_shape(bx);
        let hb = insert_brep_shape(cyl_placed);

        // Boolean difference (direct C-ABI call, no pointer args)
        assert_eq!(mk_brep_op_boolean(ha, hb, BOOLEAN_OP_DIFFERENCE), 0);
        let (hd, diff_shape) = unpack_shape_envelope(&last_blob());
        assert!(validate(&diff_shape).ok);
        let expected_vol = 8.0 - PI * 0.09 * 1.0;
        assert!((measure(&diff_shape).unwrap().volume - expected_vol).abs() < 1e-8);
        assert_eq!(mk_brep_free(hd), 0);

        // Housing
        let mut wh = BinWriter::with_capacity(96);
        wh.push_u32(HOUSING_FLAG_LABEL);
        wh.push_u32(4);
        wh.push_p3([4.0, 2.0, 1.0]);
        wh.push_f64(1.0);
        wh.push_f64(0.3);
        wh.push_f64(3.0);
        wh.push_f64(0.2);
        wh.push_bytes(b"case");
        let (st, hblob) = run_housing(&wh.finish()).unwrap();
        assert_eq!(st, 0);
        let (hh, hshape) = unpack_shape_envelope(&hblob);
        assert!(validate(&hshape).ok);
        assert_eq!(mk_brep_free(hh), 0);

        // Linear pattern + apply_pattern
        let mut wp = BinWriter::with_capacity(64);
        wp.push_u32(2);
        wp.push_u32(0);
        wp.push_p3([1.0, 0.0, 0.0]);
        wp.push_f64(1.0);
        let (st, blob) = run_pattern(PATTERN_OP_LINEAR, hb, &wp.finish()).unwrap();
        assert_eq!(st, 0);
        let mut r = BinReader::new(&blob);
        assert_eq!(r.u32().unwrap(), 2);
        let _ = r.u32().unwrap();
        let mut handles = Vec::new();
        for _ in 0..2 {
            let h = r.u64().unwrap();
            let fl = r.u32().unwrap() as usize;
            let _ = r.u32().unwrap();
            let _ = decode_fxbr(r.take(fl).unwrap()).unwrap();
            r.align8().unwrap();
            handles.push(h);
        }

        let mut wa = BinWriter::with_capacity(32);
        wa.push_u32(BOOLEAN_OP_DIFFERENCE);
        wa.push_u32(handles.len() as u32);
        for &h in &handles {
            wa.push_u64(h);
        }
        let (st, ablob) = run_pattern(PATTERN_OP_APPLY, ha, &wa.finish()).unwrap();
        assert_eq!(st, 0);
        let (hap, applied) = unpack_shape_envelope(&ablob);
        assert!(validate(&applied).ok);
        let want = 8.0 - 2.0 * PI * 0.09 * 1.0;
        assert!((measure(&applied).unwrap().volume - want).abs() < 1e-8);

        assert_eq!(mk_brep_free(hap), 0);
        for h in handles {
            assert_eq!(mk_brep_free(h), 0);
        }
        assert_eq!(mk_brep_free(ha), 0);
        assert_eq!(mk_brep_free(hb), 0);
    }

    #[test]
    fn fillet_builders_edge_blend_and_offset_roundtrip() {
        // fillet_box
        let mut wb = BinWriter::with_capacity(96);
        write_common_header(&mut wb, Some("fbox"));
        wb.push_p3([4.0, 4.0, 4.0]);
        wb.push_f64(0.5);
        let (st, blob) = run_fillet_build(FILLET_BUILD_OP_BOX, &wb.finish()).unwrap();
        assert_eq!(st, 0);
        let (hf, fbox) = unpack_shape_envelope(&blob);
        assert!(validate(&fbox).ok);
        assert_eq!(mk_brep_free(hf), 0);

        // fillet_cylinder
        let mut wc = BinWriter::with_capacity(96);
        write_common_header(&mut wc, None);
        wc.push_f64(2.0);
        wc.push_f64(5.0);
        wc.push_f64(0.4);
        let (st, blob) = run_fillet_build(FILLET_BUILD_OP_CYLINDER, &wc.finish()).unwrap();
        assert_eq!(st, 0);
        let (hfc, fcyl) = unpack_shape_envelope(&blob);
        assert!(validate(&fcyl).ok);
        assert_eq!(mk_brep_free(hfc), 0);

        // fillet_prism
        let mut wp = BinWriter::with_capacity(128);
        write_common_header(&mut wp, None);
        wp.push_f64(3.0);
        wp.push_u32(4);
        wp.push_u32(4);
        for p in [[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]] {
            wp.push_p2(p);
        }
        for rad in [0.4, 0.0, 0.4, 0.0] {
            wp.push_f64(rad);
        }
        let (st, blob) = run_fillet_build(FILLET_BUILD_OP_PRISM, &wp.finish()).unwrap();
        assert_eq!(st, 0);
        let (hfp, fprism) = unpack_shape_envelope(&blob);
        assert!(validate(&fprism).ok);
        assert_eq!(mk_brep_free(hfp), 0);

        // fillet_edge_geometry & chamfer_edge_geometry
        let bx = build_box(&BoxOptions {
            size: [4.0, 4.0, 4.0],
            ..Default::default()
        })
        .unwrap();
        let hbx = insert_brep_shape(bx);
        let mut we = BinWriter::with_capacity(16);
        we.push_u32(0);
        we.push_u32(0);
        we.push_f64(0.5);
        let ebytes = we.finish();
        let (st, fblob) = run_edge_blend(EDGE_BLEND_OP_FILLET_EDGE, hbx, &ebytes).unwrap();
        assert_eq!(st, 0);
        let mut fr = BinReader::new(&fblob);
        assert_eq!(fr.u32().unwrap(), 0); // Extrusion
        assert_eq!(fr.u32().unwrap() & 1, 1); // convex

        let (st, _) = run_edge_blend(EDGE_BLEND_OP_CHAMFER_EDGE, hbx, &ebytes).unwrap();
        assert_eq!(st, 0);
        assert_eq!(mk_brep_free(hbx), 0);

        // offset_surface
        let mut wo = BinWriter::with_capacity(128);
        wo.push_u32(0);
        wo.push_u32(0);
        wo.push_f64(0.25);
        let cyl_surf = Surface::Cylinder {
            frame: make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        write_surface_record(&mut wo, &cyl_surf);
        let (st, oblob) = run_edge_blend(EDGE_BLEND_OP_OFFSET_SURFACE, 0, &wo.finish()).unwrap();
        assert_eq!(st, 0);
        let mut or = BinReader::new(&oblob);
        match read_surface_record(&mut or).unwrap() {
            Surface::Cylinder { radius, .. } => assert!((radius - 2.25).abs() < 1e-12),
            other => panic!("expected cylinder, got {other:?}"),
        }
    }

    #[test]
    fn solid_features_and_ring_fit_roundtrip() {
        // drafted_prism
        let mut wd = BinWriter::with_capacity(128);
        write_common_header(&mut wd, None);
        wd.push_f64(3.0);
        wd.push_f64(0.15);
        wd.push_u32(4);
        wd.push_u32(0);
        for p in [[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]] {
            wd.push_p2(p);
        }
        let (st, blob) = run_solid_feature(SOLID_OP_DRAFTED_PRISM, &wd.finish()).unwrap();
        assert_eq!(st, 0);
        let (hd, ds) = unpack_shape_envelope(&blob);
        assert!(validate(&ds).ok);
        assert_eq!(mk_brep_free(hd), 0);

        // pipe_elbow
        let mut we = BinWriter::with_capacity(96);
        write_common_header(&mut we, None);
        we.push_f64(3.0);
        we.push_f64(1.0);
        we.push_f64(0.6);
        we.push_f64(2.0);
        let (st, blob) = run_solid_feature(SOLID_OP_PIPE_ELBOW, &we.finish()).unwrap();
        assert_eq!(st, 0);
        let (he, es) = unpack_shape_envelope(&blob);
        assert!(validate(&es).ok);
        assert_eq!(mk_brep_free(he), 0);

        // tub
        let mut wt = BinWriter::with_capacity(128);
        write_common_header(&mut wt, None);
        for v in [0.0, 0.0, 4.0, 3.0] {
            wt.push_f64(v);
        }
        wt.push_f64(2.0);
        for v in [0.3, 0.3, 0.3, 0.3] {
            wt.push_f64(v);
        }
        wt.push_f64(0.4);
        let (st, blob) = run_solid_feature(SOLID_OP_TUB, &wt.finish()).unwrap();
        assert_eq!(st, 0);
        let (ht, ts) = unpack_shape_envelope(&blob);
        assert!(validate(&ts).ok);
        assert_eq!(mk_brep_free(ht), 0);

        // ring_trim_curve & fit_ring_u_curve
        let mut wr = BinWriter::with_capacity(24);
        wr.push_f64(1.0);
        wr.push_f64(1e-5);
        wr.push_f64(0.5);
        let (st, rblob) = run_solid_feature(SOLID_OP_RING_TRIM_CURVE, &wr.finish()).unwrap();
        assert_eq!(st, 0);
        let mut rr = BinReader::new(&rblob);
        assert_eq!(rr.u32().unwrap(), 7);

        let mut wf = BinWriter::with_capacity(8);
        wf.push_u32(2);
        wf.push_u32(0);
        let (st, fblob) = run_solid_feature(SOLID_OP_FIT_RING_U_CURVE, &wf.finish()).unwrap();
        assert_eq!(st, 0);
        let mut fr = BinReader::new(&fblob);
        assert_eq!(fr.u32().unwrap(), 1);
    }

    #[test]
    fn cdt_trimmed_tessellate_and_collider_fit_roundtrip() {
        // CDT square
        let mut wc = BinWriter::with_capacity(128);
        wc.push_u32(4);
        wc.push_u32(1);
        for p in [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]] {
            wc.push_p2(p);
        }
        wc.push_u32(4);
        for i in 0..4u32 {
            wc.push_u32(i);
        }
        let (st, cblob) = run_cdt(&wc.finish()).unwrap();
        assert_eq!(st, 0);
        let mut cr = BinReader::new(&cblob);
        assert_eq!(cr.u32().unwrap(), 2);

        // triangulate_trimmed on a cylinder patch
        let mut wtr = BinWriter::with_capacity(256);
        wtr.push_u32(0);
        wtr.push_u32(256);
        wtr.push_u32(1);
        wtr.push_u32(0);
        wtr.push_f64(PI / 8.0);
        wtr.push_f64(0.0);
        wtr.push_f64(0.0);
        wtr.push_f64(0.0);
        let cyl_surf = Surface::Cylinder {
            frame: make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 1.0,
        };
        write_surface_record(&mut wtr, &cyl_surf);
        wtr.push_u32(4);
        wtr.push_u32(4);
        for p in [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]] {
            wtr.push_p2(p);
        }
        for id in 0..4i32 {
            wtr.push_i32(id);
        }
        wtr.pad8();
        let (st, trblob) = run_triangulate_trimmed(&wtr.finish()).unwrap();
        assert_eq!(st, 0);
        let mut trr = BinReader::new(&trblob);
        let _int_n = trr.u32().unwrap();
        let tri_n = trr.u32().unwrap();
        assert!(tri_n >= 2);

        // tessellate (sampled=1) + verify FXEM decode and compacted vertex/owner parity
        let cyl = build_cylinder(&CylinderOptions {
            radius: 1.5,
            height: 3.0,
            ..Default::default()
        })
        .unwrap();
        let hcyl = insert_brep_shape(cyl.clone());
        assert_eq!(mk_brep_op_tessellate(hcyl, 1, 0, 0), 0);
        let tblob = last_blob();
        let mut tr = BinReader::new(&tblob);
        let fxem_len = tr.u32().unwrap() as usize;
        let sample_entries = tr.u32().unwrap() as usize;
        let owner_len = tr.u32().unwrap() as usize;
        let sampled_flag = tr.u32().unwrap();
        assert_eq!(sampled_flag, 1);
        let fxem_bytes = tr.take(fxem_len).unwrap();
        let mesh = decode_fxem(fxem_bytes).unwrap();
        tr.align8().unwrap();
        assert_eq!(owner_len, mesh.faces().len());
        assert!(sample_entries > 0);
        for _ in 0..sample_entries {
            let edge_id = tr.u32().unwrap() as usize;
            let vlen = tr.u32().unwrap() as usize;
            let vids = tr.i32_vec(vlen).unwrap();
            let edge = &cyl.edges[edge_id];
            let p_start = cyl.vertices[edge.v0].p;
            let p_end = cyl.vertices[edge.v1].p;
            assert!(vids
                .iter()
                .all(|&v| v >= 0 && (v as usize) < mesh.vertex_high_water as usize));
            assert!(dist3(mesh.position(vids[0]), p_start) < 1e-9);
            assert!(dist3(mesh.position(*vids.last().unwrap()), p_end) < 1e-9);
        }
        let owners = tr.u32_vec(owner_len).unwrap();
        assert!(owners.iter().all(|&f| (f as usize) < cyl.faces.len()));

        // collider_fit (direct C-ABI call with empty payload)
        assert_eq!(mk_brep_op_collider_fit(hcyl, 0, 0), 0);
        let cfblob = last_blob();
        let mut cfr = BinReader::new(&cfblob);
        let vol = cfr.f64().unwrap();
        assert!((vol - PI * 1.5 * 1.5 * 3.0).abs() < 1e-9);
        let sample_count = cfr.u32().unwrap();
        let cand_count = cfr.u32().unwrap();
        assert!(sample_count > 0);
        assert_eq!(cand_count, 4);

        // tessellate with sampled=0 + custom UV options
        let mut wt_opt = BinWriter::with_capacity(96);
        wt_opt.push_u32(TESS_FLAG_ANGLE | TESS_FLAG_CREASE | TESS_FLAG_UV | TESS_FLAG_UV_GUTTER);
        wt_opt.push_u32(1);
        wt_opt.push_f64(PI / 12.0);
        wt_opt.push_f64(0.0);
        wt_opt.push_f64(PI / 6.0);
        wt_opt.push_f64(0.02);
        wt_opt.push_u32(4);
        wt_opt.push_i32(1);
        wt_opt.push_i32(0);
        wt_opt.push_u32(0);
        wt_opt.push_bytes(b"body");
        wt_opt.pad8();
        let (st, t0blob) = run_tessellate(hcyl, 0, &wt_opt.finish()).unwrap();
        assert_eq!(st, 0);
        let mut t0r = BinReader::new(&t0blob);
        let fxem0_len = t0r.u32().unwrap() as usize;
        assert_eq!(t0r.u32().unwrap(), 0);
        assert_eq!(t0r.u32().unwrap(), 0);
        assert_eq!(t0r.u32().unwrap(), 0);
        let mesh0 = decode_fxem(t0r.take(fxem0_len).unwrap()).unwrap();
        assert!(!mesh0.faces().is_empty());

        assert_eq!(mk_brep_free(hcyl), 0);
    }

    #[test]
    fn loft_sweep_revolve_shell_revolve_profile_rail_shell_and_blends() {
        let z_frame = |z: f64| Frame {
            o: [0.0, 0.0, z],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 1.0, 0.0],
            z: [0.0, 0.0, 1.0],
        };

        // revolve_shell
        let mut wrs = BinWriter::with_capacity(128);
        wrs.push_u32(SHELL_FLAG_LABEL);
        wrs.push_u32(3);
        wrs.push_u32(0);
        wrs.push_u32(0);
        wrs.push_f64(0.0);
        wrs.push_f64(0.0);
        wrs.push_bytes(b"cup");
        wrs.pad8();
        wrs.push_f64(0.4);
        wrs.push_u32(3);
        wrs.push_u32(0);
        for p in [[0.0, 0.0], [3.0, 0.0], [3.0, 4.0]] {
            wrs.push_p2(p);
        }
        let (st, blob) = run_solid_feature(SOLID_OP_REVOLVE_SHELL, &wrs.finish()).unwrap();
        assert_eq!(st, 0);
        let (hrs, rss) = unpack_shape_envelope(&blob);
        assert!(validate(&rss).ok);
        assert_eq!(mk_brep_free(hrs), 0);

        // loft
        let mut wl = BinWriter::with_capacity(512);
        wl.push_u32(LOFT_FLAG_MODE);
        wl.push_u32(0); // Ruled
        wl.push_u32(0);
        wl.push_u32(2); // 2 sections
        wl.push_u32(0);
        wl.push_u32(0);
        wl.push_f64(0.0);
        wl.push_f64(0.0);
        for (z, s) in [(0.0, 2.0), (3.0, 1.0)] {
            wl.push_frame(&z_frame(z));
            wl.push_u32(4);
            wl.push_u32(0);
            for p in [[-s, -s], [s, -s], [s, s], [-s, s]] {
                wl.push_p2(p);
            }
        }
        let (st, blob) = run_solid_feature(SOLID_OP_LOFT, &wl.finish()).unwrap();
        assert_eq!(st, 0);
        let (hl, ls) = unpack_shape_envelope(&blob);
        assert!(validate(&ls).ok);
        assert_eq!(mk_brep_free(hl), 0);

        // sweep along a line
        let mut wsw = BinWriter::with_capacity(256);
        wsw.push_u32(SWEEP_FLAG_RANGE);
        wsw.push_u32(0);
        wsw.push_u32(0);
        wsw.push_u32(0);
        wsw.push_f64(0.0);
        wsw.push_f64(0.0);
        wsw.push_f64(0.0);
        wsw.push_f64(4.0);
        wsw.push_f64(0.0);
        wsw.push_f64(0.0);
        wsw.push_p3([1.0, 0.0, 0.0]);
        write_curve_record(
            &mut wsw,
            &Curve::Line {
                o: [0.0, 0.0, 0.0],
                d: [0.0, 0.0, 1.0],
            },
        );
        wsw.push_u32(4);
        wsw.push_u32(0);
        for p in [[-1.0, -1.0], [1.0, -1.0], [1.0, 1.0], [-1.0, 1.0]] {
            wsw.push_p2(p);
        }
        let (st, blob) = run_solid_feature(SOLID_OP_SWEEP, &wsw.finish()).unwrap();
        assert_eq!(st, 0);
        let (hsw, sws) = unpack_shape_envelope(&blob);
        assert!(validate(&sws).ok);
        assert_eq!(mk_brep_free(hsw), 0);

        // revolve_profile
        let mut wrp = BinWriter::with_capacity(256);
        wrp.push_u32(0);
        wrp.push_u32(3);
        wrp.push_u32(0);
        wrp.push_u32(0);
        wrp.push_f64(0.0);
        wrp.push_f64(0.0);
        wrp.push_f64(0.0);
        wrp.push_p2([0.0, 0.0]);
        wrp.push_u32(0);
        wrp.push_u32(0);
        wrp.push_p2([2.0, 0.0]);
        wrp.push_u32(0);
        wrp.push_u32(0);
        wrp.push_p2([2.0, 2.0]);
        wrp.push_u32(0);
        wrp.push_u32(0);
        wrp.push_p2([0.0, 2.0]);
        let (st, blob) = run_solid_feature(SOLID_OP_REVOLVE_PROFILE, &wrp.finish()).unwrap();
        assert_eq!(st, 0);
        let (hrp, rps) = unpack_shape_envelope(&blob);
        assert!(validate(&rps).ok);
        assert_eq!(mk_brep_free(hrp), 0);

        // build_rail_shell
        let mut wrsh = BinWriter::with_capacity(512);
        wrsh.push_u32(0);
        wrsh.push_u32(1); // path_degree
        wrsh.push_u32(2); // station_count
        wrsh.push_u32(1); // ring_count
        wrsh.push_u32(4); // label_len
        wrsh.push_u32(0); // role_len
        wrsh.push_f64(4.0); // size
        wrsh.push_f64(0.0);
        wrsh.push_f64(0.0);
        wrsh.push_frame(&z_frame(0.0));
        wrsh.push_frame(&z_frame(2.0));
        wrsh.push_bytes(b"rail");
        wrsh.pad8();
        wrsh.push_f64(0.0);
        wrsh.push_f64(1.0);
        for z in [0.0, 2.0] {
            wrsh.push_u32(4);
            wrsh.push_u32(0);
            for p in [
                [-1.0, -1.0, z],
                [1.0, -1.0, z],
                [1.0, 1.0, z],
                [-1.0, 1.0, z],
            ] {
                wrsh.push_p3(p);
            }
        }
        let (st, blob) = run_solid_feature(SOLID_OP_RAIL_SHELL, &wrsh.finish()).unwrap();
        assert_eq!(st, 0);
        let (hrsh, rshs) = unpack_shape_envelope(&blob);
        assert!(validate(&rshs).ok);
        assert_eq!(mk_brep_free(hrsh), 0);

        // section_of, fillet_between, chamfer_between on two orthogonal planes along +z
        let line_edge = Curve::Line {
            o: [0.0, 0.0, 0.0],
            d: [0.0, 0.0, 1.0],
        };
        let plane_a = Surface::Plane {
            frame: make_frame([0.0; 3], [0.0, -1.0, 0.0], Some([1.0, 0.0, 0.0])),
        };
        let plane_b = Surface::Plane {
            frame: make_frame([0.0; 3], [-1.0, 0.0, 0.0], Some([0.0, 1.0, 0.0])),
        };
        let mut wsec = BinWriter::with_capacity(384);
        wsec.push_f64(0.5);
        write_curve_record(&mut wsec, &line_edge);
        wsec.push_u32(0);
        wsec.push_u32(0);
        wsec.push_p3([1.0, 0.0, 0.0]);
        write_surface_record(&mut wsec, &plane_a);
        wsec.push_u32(0);
        wsec.push_u32(0);
        wsec.push_p3([0.0, 1.0, 0.0]);
        write_surface_record(&mut wsec, &plane_b);
        let (st, _) = run_edge_blend(EDGE_BLEND_OP_SECTION_OF, 0, &wsec.finish()).unwrap();
        assert_eq!(st, 0);

        let mut wfb = BinWriter::with_capacity(416);
        wfb.push_f64(0.5);
        wfb.push_f64(0.25);
        wfb.push_f64(1e-6);
        write_curve_record(&mut wfb, &line_edge);
        wfb.push_u32(0);
        wfb.push_u32(0);
        wfb.push_p3([1.0, 0.0, 0.0]);
        write_surface_record(&mut wfb, &plane_a);
        wfb.push_u32(0);
        wfb.push_u32(0);
        wfb.push_p3([0.0, 1.0, 0.0]);
        write_surface_record(&mut wfb, &plane_b);
        let fb_bytes = wfb.finish();
        let (st, _) = run_edge_blend(EDGE_BLEND_OP_FILLET_BETWEEN, 0, &fb_bytes).unwrap();
        assert_eq!(st, 0);
        let (st, _) = run_edge_blend(EDGE_BLEND_OP_CHAMFER_BETWEEN, 0, &fb_bytes).unwrap();
        assert_eq!(st, 0);

        // circular_pattern & mirror_pair + error paths
        let tool = build_cylinder(&CylinderOptions {
            radius: 0.25,
            height: 2.0,
            ..Default::default()
        })
        .unwrap();
        let tool_off = transform_shape(
            &tool,
            &Placement {
                rot: IDENTITY_PLACEMENT.rot,
                t: [1.0, 0.0, 0.0],
            },
        )
        .unwrap();
        let ht = insert_brep_shape(tool_off);

        let mut wcp = BinWriter::with_capacity(64);
        wcp.push_u32(0);
        wcp.push_u32(3);
        wcp.push_p3([0.0, 0.0, 0.0]);
        wcp.push_p3([0.0, 0.0, 1.0]);
        wcp.push_f64(0.0);
        let (st, cblob) = run_pattern(PATTERN_OP_CIRCULAR, ht, &wcp.finish()).unwrap();
        assert_eq!(st, 0);
        let mut cr = BinReader::new(&cblob);
        assert_eq!(cr.u32().unwrap(), 3);
        let _ = cr.u32().unwrap();
        for _ in 0..3 {
            let h = cr.u64().unwrap();
            let fl = cr.u32().unwrap() as usize;
            let _ = cr.u32().unwrap();
            let _ = cr.take(fl).unwrap();
            cr.align8().unwrap();
            assert_eq!(mk_brep_free(h), 0);
        }

        let mut wmp = BinWriter::with_capacity(48);
        wmp.push_p3([0.0, 0.0, 0.0]);
        wmp.push_p3([0.0, 0.0, 1.0]);
        let (st, mblob) = run_pattern(PATTERN_OP_MIRROR_PAIR, ht, &wmp.finish()).unwrap();
        assert_eq!(st, 0);
        let mut mr = BinReader::new(&mblob);
        assert_eq!(mr.u32().unwrap(), 2);
        let _ = mr.u32().unwrap();
        for _ in 0..2 {
            let h = mr.u64().unwrap();
            let fl = mr.u32().unwrap() as usize;
            let _ = mr.u32().unwrap();
            let _ = mr.take(fl).unwrap();
            mr.align8().unwrap();
            assert_eq!(mk_brep_free(h), 0);
        }

        // Invalid handle -> < 0; invalid op_tag -> < 0
        assert!(mk_brep_op_boolean(0, ht, BOOLEAN_OP_UNION) < 0);
        assert!(mk_brep_op_boolean(ht, ht, 99) < 0);
        assert_eq!(mk_brep_free(ht), 0);
    }

    #[test]
    fn tessellate_to_mesh_matches_sampled_fxem_without_roundtrip() {
        use crate::mk_mesh_dispose;

        let cyl = build_cylinder(&CylinderOptions {
            radius: 1.5,
            height: 3.0,
            ..Default::default()
        })
        .unwrap();
        let hcyl = insert_brep_shape(cyl);

        // Compare against FXEM sampled path
        assert_eq!(mk_brep_op_tessellate(hcyl, 1, 0, 0), 0);
        let fxem_blob = last_blob();
        let mut fr = BinReader::new(&fxem_blob);
        let fxem_len = fr.u32().unwrap() as usize;
        let _sample_entries = fr.u32().unwrap();
        let owner_len = fr.u32().unwrap() as usize;
        let _sampled_flag = fr.u32().unwrap();
        let fxem_mesh = decode_fxem(fr.take(fxem_len).unwrap()).unwrap();

        // Now run zero-roundtrip handle path
        assert_eq!(mk_brep_tessellate_to_mesh(hcyl, 0, 0), 0);
        let mblob = last_blob();
        let mut mr = BinReader::new(&mblob);
        let mesh_handle = mr.u64().unwrap();
        let json_len = mr.u32().unwrap() as usize;
        let json = mr.utf8(json_len).unwrap();
        assert_eq!(mr.remaining(), 0);
        assert!(json.contains("\"samples\":["));
        assert!(json.contains("\"owner\":["));
        assert!(json.contains("\"names\":{\"labels\":["));

        let (v_count, f_count) = RT.with(|rt| {
            let m = rt.borrow().mesh(mesh_handle).unwrap();
            (m.vertex_count(), m.face_count())
        });
        assert_eq!(v_count, fxem_mesh.vertex_count());
        assert_eq!(f_count, fxem_mesh.face_count());
        assert_eq!(f_count, owner_len);

        assert_eq!(mk_mesh_dispose(mesh_handle), 0);
        assert_eq!(mk_brep_free(hcyl), 0);
        assert!(mk_brep_tessellate_to_mesh(hcyl, 0, 0) < 0);
    }
}
