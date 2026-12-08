//! Scalar C-ABI WASM exports for B-Rep exact queries, SSI, surface intersections, and trims.
//!
//! Status convention for `-> i32` exports (matching `brep.rs` and `nurbs.rs`):
//! - `0`: succeeded (`rt.last_blob` holds the binary output payload)
//! - `1`: domain/validation error (`rt.last_blob` holds structured `BevelError` JSON)
//! - `< 0`: kernel/FFI error (`rt.last_error_*` holds `KernelError`)

use std::fmt::Write as _;

use forgeax_modeling_kernel::brep::intersect::{
    intersect_surfaces, BranchPCurve, IntersectOptions, IntersectionBranch, IntersectionPartial,
    IntersectionPartialCode, IntersectionReceipt, IntersectionWindow, SurfaceIntersection,
};
use forgeax_modeling_kernel::brep::query::clearance::{
    Clearance, ClearanceKind, ClearanceOptions, ClearanceOwner, DeepestSample,
};
use forgeax_modeling_kernel::brep::query::contour::{contour_face, FaceContours, FaceCurve};
use forgeax_modeling_kernel::brep::query::distance::{
    closed_shells, closest_on_edge, closest_on_face, inside_at, shape_pieces, Closest, Contact,
    ContainmentInner, ShapeDistance, SignedDistance, NUDGE_FRACTIONS,
};
use forgeax_modeling_kernel::brep::query::obb::obb_distance;
use forgeax_modeling_kernel::brep::query::pair_search::{search_pairs, SearchOptions};
use forgeax_modeling_kernel::brep::query::pieces::{point_piece, Foot, Piece};
use forgeax_modeling_kernel::brep::query::section::{
    section_by_plane, Plane, PlaneSection, SectionOptions,
};
use forgeax_modeling_kernel::brep::query::silhouette::{
    silhouette, Camera, Silhouette, SilhouetteOptions,
};
use forgeax_modeling_kernel::brep::query::stitch::{
    join_branches, stitch, ChainEnd, ChainEndReason, JoinBranch, JoinedChain, JoinedCurve,
};
use forgeax_modeling_kernel::brep::query::trim_index::trim_index_of;
use forgeax_modeling_kernel::brep::ssi::intersect_faces;
use forgeax_modeling_kernel::brep::ssi::types::{
    ParamBox, SsiBranch, SsiEnd, SsiFace, SsiIssue, SsiOptions, SsiReason, SsiResult, SsiStatus,
};
use forgeax_modeling_kernel::brep::surfaces::{surface_normal, surface_point};
use forgeax_modeling_kernel::brep::trim::{
    boundary_distance, classify_on_face, face_trim, TrimClass,
};
use forgeax_modeling_kernel::brep::trim_span::{
    cut_branch, cut_branch_with_samples, BranchSpan, BranchSpans, SpanCut, SpanCutKind, SpanSide,
};
use forgeax_modeling_kernel::brep::types::{
    brep_fail, BrepDetailCode, BrepShape, Curve, Frame, PCurve, Surface,
};
use forgeax_modeling_kernel::brep::vec::{cross3, dist3, dot3, len3, sub3, P2, P3};
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::nurbs::types::{NurbsCurve, NurbsSurface};
use forgeax_modeling_kernel::ops::bevel_full::BevelError;

use crate::brep::{run_counted, with_brep_entries2, with_brep_entry_mut, with_brep_shape};
use crate::kernel_status;

// ---- Wire Constants -----------------------------------------------------------------------

const CLEARANCE_FLAG_TOL: u32 = 1 << 0;
const CLEARANCE_FLAG_MAX_ERROR: u32 = 1 << 1;
const CLEARANCE_FLAG_STOP_BELOW: u32 = 1 << 2;
const CLEARANCE_FLAG_BUDGET: u32 = 1 << 3;
const CLEARANCE_FLAG_SAMPLE_DEPTH: u32 = 1 << 4;

const SECTION_FLAG_RESOLUTION: u32 = 1 << 0;
const SECTION_FLAG_FLAT_TOL: u32 = 1 << 1;

const SIL_FLAG_RESOLUTION: u32 = 1 << 0;
const SIL_FLAG_EDGE_SAMPLES: u32 = 1 << 1;

const CONTOUR_FIELD_PLANE: u32 = 0;
const CONTOUR_FIELD_ORTHO_FACING: u32 = 1;
const CONTOUR_FIELD_PERSP_FACING: u32 = 2;
const CONTOUR_FIELD_LINEAR_UV: u32 = 3;
const CONTOUR_FIELD_SPHERE: u32 = 4;

const STITCH_OP_STITCH: u32 = 0;
const STITCH_OP_JOIN_BRANCHES: u32 = 1;

const SSI_FLAG_TOL: u32 = 1 << 0;
const SSI_FLAG_MIN_ANGLE: u32 = 1 << 1;
const SSI_FLAG_SEED_RESOLUTION: u32 = 1 << 2;
const SSI_FLAG_SAG: u32 = 1 << 3;
const SSI_FLAG_MAX_STEPS: u32 = 1 << 4;

const INTERSECT_FLAG_WINDOW: u32 = 1 << 0;
const INTERSECT_FLAG_IDS: u32 = 1 << 1;

const CUT_BRANCH_FLAG_SAMPLES: u32 = 1 << 0;

const NUDGE_DIRECTIONS: [P3; 6] = [
    [1.0, 0.0, 0.0],
    [-1.0, 0.0, 0.0],
    [0.0, 1.0, 0.0],
    [0.0, -1.0, 0.0],
    [0.0, 0.0, 1.0],
    [0.0, 0.0, -1.0],
];

// ---- Memory, Error & Status Helpers -------------------------------------------------------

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

fn domain_result<T>(
    res: Result<T, BevelError>,
    encode: impl FnOnce(T) -> Vec<u8>,
) -> Result<(i32, Vec<u8>), KernelError> {
    match res {
        Ok(val) => Ok((0, encode(val))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

#[inline]
fn tol_search_options(tol: f64) -> SearchOptions {
    if tol.is_finite() && tol > 0.0 {
        SearchOptions {
            tol: Some(tol),
            ..SearchOptions::default()
        }
    } else {
        SearchOptions::default()
    }
}

// ---- Binary Codec Helpers -----------------------------------------------------------------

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

    fn f64(&mut self) -> Option<f64> {
        let b = self.take(8)?;
        Some(f64::from_bits(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ])))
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

    fn push_frame(&mut self, f: Frame) {
        self.push_p3(f.o);
        self.push_p3(f.x);
        self.push_p3(f.y);
        self.push_p3(f.z);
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

// ---- Geometry Record Encoders & Decoders (FXBR-compatible) --------------------------------

fn read_nurbs_curve_payload(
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

fn write_nurbs_curve_payload(w: &mut BinWriter, nc: &NurbsCurve) {
    for &p in &nc.points {
        w.push_p3(p);
    }
    if let Some(ws) = &nc.weights {
        for &wt in ws {
            w.push_f64(wt);
        }
    }
    for &k in &nc.knots {
        w.push_f64(k);
    }
}

fn write_nurbs_curve_standalone(w: &mut BinWriter, nc: &NurbsCurve) {
    w.push_u32(nc.degree as u32);
    w.push_u32(u32::from(nc.weights.is_some()));
    w.push_u32(nc.points.len() as u32);
    w.push_u32(nc.knots.len() as u32);
    write_nurbs_curve_payload(w, nc);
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
            Some(Curve::Nurbs(read_nurbs_curve_payload(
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

fn write_curve_record(w: &mut BinWriter, c: &Curve) {
    match c {
        Curve::Line { o, d } => {
            w.push_u32(0);
            w.push_u32(0);
            w.push_p3(*o);
            w.push_p3(*d);
        }
        Curve::Circle { frame, radius } => {
            w.push_u32(1);
            w.push_u32(0);
            w.push_frame(*frame);
            w.push_f64(*radius);
        }
        Curve::Ellipse { frame, a, b } => {
            w.push_u32(2);
            w.push_u32(0);
            w.push_frame(*frame);
            w.push_f64(*a);
            w.push_f64(*b);
        }
        Curve::Nurbs(nc) => {
            w.push_u8(3);
            w.push_u8(u8::from(nc.weights.is_some()));
            w.push_u16(0);
            w.push_u32(nc.degree as u32);
            w.push_u32(nc.points.len() as u32);
            w.push_u32(nc.knots.len() as u32);
            write_nurbs_curve_payload(w, nc);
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

fn read_pcurve_standalone(r: &mut BinReader<'_>) -> Option<PCurve> {
    let ptag = r.u8()?;
    let pflags = r.u8()?;
    let dir_byte = r.u8()? as i8;
    let pad0 = r.u8()?;
    let pad1 = r.u32()?;
    if pad0 != 0 || pad1 != 0 {
        return None;
    }
    match ptag {
        0 if pflags == 0 && dir_byte == 0 => Some(PCurve::Line {
            o: r.p2()?,
            d: r.p2()?,
        }),
        1 if pflags == 0 => Some(PCurve::Circle {
            c: r.p2()?,
            r: r.f64()?,
            phase: r.f64()?,
            dir: dir_byte,
        }),
        2 if pflags <= 1 && dir_byte == 0 => {
            let degree = r.u32()? as usize;
            let point_count = r.u32()? as usize;
            let knot_count = r.u32()? as usize;
            let pad = r.u32()?;
            if pad != 0 {
                return None;
            }
            Some(PCurve::Nurbs(read_nurbs_curve_payload(
                r,
                degree,
                pflags == 1,
                point_count,
                knot_count,
            )?))
        }
        _ => None,
    }
}

fn write_pcurve_standalone(w: &mut BinWriter, pc: &PCurve) {
    match pc {
        PCurve::Line { o, d } => {
            w.push_u8(0);
            w.push_u8(0);
            w.push_u8(0);
            w.push_u8(0);
            w.push_u32(0);
            w.push_p2(*o);
            w.push_p2(*d);
        }
        PCurve::Circle { c, r, phase, dir } => {
            w.push_u8(1);
            w.push_u8(0);
            w.push_u8(*dir as u8);
            w.push_u8(0);
            w.push_u32(0);
            w.push_p2(*c);
            w.push_f64(*r);
            w.push_f64(*phase);
        }
        PCurve::Nurbs(nc) => {
            w.push_u8(2);
            w.push_u8(u8::from(nc.weights.is_some()));
            w.push_u8(0);
            w.push_u8(0);
            w.push_u32(0);
            w.push_u32(nc.degree as u32);
            w.push_u32(nc.points.len() as u32);
            w.push_u32(nc.knots.len() as u32);
            w.push_u32(0);
            write_nurbs_curve_payload(w, nc);
        }
    }
}

fn write_branch_pcurve(w: &mut BinWriter, bp: &BranchPCurve) {
    match bp {
        BranchPCurve::Exact(pc) => {
            w.push_u32(0);
            w.push_u32(0);
            write_pcurve_standalone(w, pc);
        }
        BranchPCurve::Lifted {
            t0,
            span,
            u_period,
            v_period,
            us,
            vs,
            ..
        } => {
            let n = us.len().min(vs.len());
            w.push_u32(1);
            w.push_u32(0);
            w.push_f64(*t0);
            w.push_f64(*span);
            w.push_f64(*u_period);
            w.push_f64(*v_period);
            w.push_u32(n as u32);
            w.push_u32(0);
            for &u in &us[..n] {
                w.push_f64(u);
            }
            for &v in &vs[..n] {
                w.push_f64(v);
            }
        }
    }
}

fn read_branch_pcurve(
    r: &mut BinReader<'_>,
    surface: &Surface,
    curve: &Curve,
) -> Option<BranchPCurve> {
    let kind = r.u32()?;
    let pad = r.u32()?;
    if pad != 0 {
        return None;
    }
    match kind {
        0 => Some(BranchPCurve::Exact(read_pcurve_standalone(r)?)),
        1 => {
            let t0 = r.f64()?;
            let span = r.f64()?;
            let u_period = r.f64()?;
            let v_period = r.f64()?;
            let n = r.u32()? as usize;
            let pad2 = r.u32()?;
            if pad2 != 0 {
                return None;
            }
            let us = r.f64_vec(n)?;
            let vs = r.f64_vec(n)?;
            Some(BranchPCurve::Lifted {
                surface: surface.clone(),
                curve: curve.clone(),
                t0,
                span,
                u_period,
                v_period,
                us,
                vs,
            })
        }
        _ => None,
    }
}

// ---- Query Result Encoders ----------------------------------------------------------------

fn write_foot(w: &mut BinWriter, foot: Foot) {
    match foot {
        Foot::Face { id, u, v, point } => {
            w.push_u32(0);
            w.push_i32(id as i32);
            w.push_f64(u);
            w.push_f64(v);
            w.push_p3(point);
        }
        Foot::Edge { id, t, point } => {
            w.push_u32(1);
            w.push_i32(id as i32);
            w.push_f64(t);
            w.push_f64(0.0);
            w.push_p3(point);
        }
        Foot::Vertex { id, point } => {
            w.push_u32(2);
            w.push_i32(id);
            w.push_f64(0.0);
            w.push_f64(0.0);
            w.push_p3(point);
        }
    }
}

fn encode_closest(c: Closest) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(96);
    w.push_f64(c.distance);
    w.push_f64(c.error_bound);
    w.push_p3(c.point);
    w.push_u32(c.work as u32);
    w.push_u32(0);
    write_foot(&mut w, c.foot);
    w.finish()
}

fn encode_signed_distance(sd: SignedDistance) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(88);
    w.push_f64(sd.value);
    w.push_f64(sd.error_bound);
    w.push_p3(sd.point);
    write_foot(&mut w, sd.foot);
    w.finish()
}

fn encode_shape_distance(d: ShapeDistance) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(176);
    w.push_f64(d.distance);
    w.push_f64(d.error_bound);
    match d.contact {
        Contact::Separate => {
            w.push_u32(0);
            w.push_u32(0);
            w.push_f64(0.0);
        }
        Contact::Contact { gap } => {
            w.push_u32(1);
            w.push_u32(0);
            w.push_f64(gap);
        }
        Contact::Containment { inner, clearance } => {
            w.push_u32(2);
            w.push_u32(match inner {
                ContainmentInner::A => 0,
                ContainmentInner::B => 1,
            });
            w.push_f64(clearance);
        }
    }
    w.push_p3(d.point_a);
    w.push_p3(d.point_b);
    write_foot(&mut w, d.foot_a);
    write_foot(&mut w, d.foot_b);
    w.finish()
}

fn encode_clearance(c: Clearance) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(208);
    let kind_id = match c.kind {
        ClearanceKind::Clear => 0,
        ClearanceKind::Touching => 1,
        ClearanceKind::Interfering => 2,
        ClearanceKind::Contained => 3,
    };
    w.push_u32(kind_id);
    w.push_u32(c.samples as u32);
    match c.deepest {
        Some(DeepestSample { point, of }) => {
            w.push_u32(1);
            w.push_u32(match of {
                ClearanceOwner::A => 0,
                ClearanceOwner::B => 1,
            });
            w.push_f64(c.gap);
            w.push_f64(c.error_bound);
            w.push_f64(c.depth);
            w.push_p3(point);
        }
        None => {
            w.push_u32(0);
            w.push_u32(0);
            w.push_f64(c.gap);
            w.push_f64(c.error_bound);
            w.push_f64(c.depth);
            w.push_p3([0.0, 0.0, 0.0]);
        }
    }
    w.push_p3(c.point_a);
    w.push_p3(c.point_b);
    write_foot(&mut w, c.foot_a);
    write_foot(&mut w, c.foot_b);
    w.finish()
}

fn write_joined_curve(w: &mut BinWriter, c: &JoinedCurve) {
    w.push_u32(u32::from(c.closed));
    w.push_u32(c.points.len() as u32);
    w.push_u32(c.faces.len() as u32);
    w.push_u32(0);
    for &p in &c.points {
        w.push_p3(p);
    }
    for &f in &c.faces {
        w.push_u32(f as u32);
    }
    w.pad8();
}

fn write_face_curve(w: &mut BinWriter, c: &FaceCurve) {
    w.push_u32(c.face as u32);
    w.push_u32(u32::from(c.closed));
    w.push_u32(c.uv.len() as u32);
    w.push_u32(c.points.len() as u32);
    for &uv in &c.uv {
        w.push_p2(uv);
    }
    for &p in &c.points {
        w.push_p3(p);
    }
}

fn read_face_curve(r: &mut BinReader<'_>) -> Option<FaceCurve> {
    let face = r.u32()? as usize;
    let closed = match r.u32()? {
        0 => false,
        1 => true,
        _ => return None,
    };
    let n_uv = r.u32()? as usize;
    let n_pts = r.u32()? as usize;
    let uv = r.p2_vec(n_uv)?;
    let points = r.p3_vec(n_pts)?;
    Some(FaceCurve {
        face,
        uv,
        points,
        closed,
    })
}

fn encode_plane_section(sec: PlaneSection) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(128 + sec.curves.len() * 64);
    w.push_p3(sec.plane.origin);
    w.push_p3(sec.plane.normal);
    w.push_f64(sec.residual);
    w.push_f64(sec.chord_residual);
    w.push_u32(sec.curves.len() as u32);
    w.push_u32(sec.coplanar_faces.len() as u32);
    for &f in &sec.coplanar_faces {
        w.push_u32(f as u32);
    }
    w.pad8();
    for c in &sec.curves {
        write_joined_curve(&mut w, c);
    }
    w.finish()
}

fn encode_silhouette(sil: Silhouette) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(128 + (sil.contours.len() + sil.edges.len()) * 64);
    w.push_f64(sil.residual);
    w.push_u32(sil.contours.len() as u32);
    w.push_u32(sil.edges.len() as u32);
    for c in &sil.contours {
        write_joined_curve(&mut w, c);
    }
    for poly in &sil.edges {
        w.push_u32(poly.len() as u32);
        w.push_u32(0);
        for &p in poly {
            w.push_p3(p);
        }
    }
    w.finish()
}

fn encode_face_contours(fc: FaceContours) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(64 + fc.curves.len() * 64);
    w.push_u32(u32::from(fc.flat));
    w.push_u32(fc.curves.len() as u32);
    w.push_f64(fc.residual);
    w.push_f64(fc.chord_residual);
    for c in &fc.curves {
        write_face_curve(&mut w, c);
    }
    w.finish()
}

fn encode_joined_curves(curves: &[JoinedCurve]) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(16 + curves.len() * 64);
    w.push_u32(curves.len() as u32);
    w.push_u32(0);
    for c in curves {
        write_joined_curve(&mut w, c);
    }
    w.finish()
}

fn encode_joined_chains(chains: &[JoinedChain]) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(16 + chains.len() * 96);
    w.push_u32(chains.len() as u32);
    w.push_u32(0);
    for ch in chains {
        w.push_u32(u32::from(ch.closed));
        w.push_u32(ch.branches.len() as u32);
        w.push_u32(ch.ends.len() as u32);
        w.push_u32(0);
        for &b in &ch.branches {
            w.push_u32(b as u32);
        }
        w.pad8();
        for &ChainEnd { point, gap, reason } in &ch.ends {
            let reason_id = match reason {
                ChainEndReason::GapOverTol => 0,
                ChainEndReason::Junction => 1,
                ChainEndReason::Boundary => 2,
                ChainEndReason::Open => 3,
            };
            w.push_u32(reason_id);
            w.push_u32(u32::from(gap.is_some()));
            w.push_f64(gap.unwrap_or(0.0));
            w.push_p3(point);
        }
    }
    w.finish()
}

const fn ssi_reason_id(reason: SsiReason) -> u32 {
    match reason {
        SsiReason::SsiNearTangent => 0,
        SsiReason::SsiTangentContact => 1,
        SsiReason::SsiSingular => 2,
        SsiReason::SsiStepLimit => 3,
        SsiReason::SsiFitTolerance => 4,
        SsiReason::SsiPairUnsupported => 5,
        SsiReason::SsiSeedBudget => 6,
    }
}

const fn ssi_end_id(end: SsiEnd) -> u32 {
    match end {
        SsiEnd::Closed => 0,
        SsiEnd::Boundary => 1,
        SsiEnd::NearTangent => 2,
        SsiEnd::Singular => 3,
        SsiEnd::StepLimit => 4,
    }
}

fn encode_ssi_result(res: SsiResult) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(64 + res.branches.len() * 512 + res.issues.len() * 40);
    w.push_u32(match res.status {
        SsiStatus::Ok => 0,
        SsiStatus::Partial => 1,
    });
    w.push_u32(res.branches.len() as u32);
    w.push_u32(res.issues.len() as u32);
    w.push_u32(res.stats.leaves as u32);
    w.push_u32(res.stats.seeds as u32);
    w.push_u32(res.stats.steps as u32);
    for br in &res.branches {
        write_ssi_branch(&mut w, br);
    }
    for iss in &res.issues {
        write_ssi_issue(&mut w, iss);
    }
    w.finish()
}

fn write_ssi_branch(w: &mut BinWriter, br: &SsiBranch) {
    let n = br.points.len().min(br.uv_a.len()).min(br.uv_b.len());
    w.push_u32(u32::from(br.closed));
    w.push_u32(ssi_end_id(br.ends[0]));
    w.push_u32(ssi_end_id(br.ends[1]));
    w.push_u32(n as u32);
    w.push_f64(br.bound);
    for &p in &br.points[..n] {
        w.push_p3(p);
    }
    for &uv in &br.uv_a[..n] {
        w.push_p2(uv);
    }
    for &uv in &br.uv_b[..n] {
        w.push_p2(uv);
    }
    write_nurbs_curve_standalone(w, &br.curve);
    write_nurbs_curve_standalone(w, &br.on_a);
    write_nurbs_curve_standalone(w, &br.on_b);
}

fn write_ssi_issue(w: &mut BinWriter, iss: &SsiIssue) {
    w.push_u32(ssi_reason_id(iss.reason));
    w.push_u32(u32::from(iss.point.is_some()));
    w.push_u32(u32::from(iss.branch.is_some()));
    w.push_u32(iss.branch.unwrap_or(0) as u32);
    w.push_p3(iss.point.unwrap_or([0.0, 0.0, 0.0]));
}

fn encode_surface_intersection(sec: SurfaceIntersection) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(64 + sec.branches.len() * 256 + sec.partials.len() * 56);
    w.push_u32(sec.branches.len() as u32);
    w.push_u32(sec.partials.len() as u32);
    for br in &sec.branches {
        w.push_u32(u32::from(br.closed));
        match br.receipt {
            IntersectionReceipt::ClosedForm => {
                w.push_u32(0);
                w.push_f64(br.t0);
                w.push_f64(br.t1);
                w.push_f64(0.0);
            }
            IntersectionReceipt::Bound { bound } => {
                w.push_u32(1);
                w.push_f64(br.t0);
                w.push_f64(br.t1);
                w.push_f64(bound);
            }
        }
        write_curve_record(&mut w, &br.curve);
        write_branch_pcurve(&mut w, &br.on_a);
        write_branch_pcurve(&mut w, &br.on_b);
    }
    for &IntersectionPartial {
        code,
        surfaces,
        gap,
        contact,
        reason,
    } in &sec.partials
    {
        let code_id = match code {
            IntersectionPartialCode::SsiTangent => 0,
            IntersectionPartialCode::SsiCoincident => 1,
            IntersectionPartialCode::SsiUnsupported => 2,
        };
        let mut pflags = 0u32;
        if gap.is_some() {
            pflags |= 1 << 0;
        }
        if contact.is_some() {
            pflags |= 1 << 1;
        }
        if reason.is_some() {
            pflags |= 1 << 2;
        }
        w.push_u32(code_id);
        w.push_u32(surfaces[0] as u32);
        w.push_u32(surfaces[1] as u32);
        w.push_u32(pflags);
        w.push_u32(reason.map_or(0, ssi_reason_id));
        w.push_u32(0);
        w.push_f64(gap.unwrap_or(0.0));
        w.push_p3(contact.unwrap_or([0.0, 0.0, 0.0]));
    }
    w.finish()
}

fn encode_branch_spans(out: BranchSpans) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(8 + out.cuts.len() * 40 + out.spans.len() * 48);
    w.push_u32(out.cuts.len() as u32);
    w.push_u32(out.spans.len() as u32);
    for &SpanCut { t, on, kind, p } in &out.cuts {
        w.push_u32(match on {
            SpanSide::A => 0,
            SpanSide::B => 1,
        });
        w.push_u32(match kind {
            SpanCutKind::USeam => 0,
            SpanCutKind::VSeam => 1,
            SpanCutKind::Pole => 2,
            SpanCutKind::Apex => 3,
        });
        w.push_f64(t);
        w.push_p3(p);
    }
    for &BranchSpan {
        t0,
        t1,
        shift_a,
        shift_b,
    } in &out.spans
    {
        w.push_f64(t0);
        w.push_f64(t1);
        w.push_p2(shift_a);
        w.push_p2(shift_b);
    }
    w.finish()
}

// ---- Per-Handle Cached Piece Query Helpers ------------------------------------------------

fn ensure_cached_pieces(handle: u64) -> Result<Result<(), BevelError>, KernelError> {
    with_brep_entry_mut(handle, |entry| {
        if entry.pieces.is_none() {
            match run_counted(|| shape_pieces(&entry.shape)) {
                Ok(pieces) => entry.pieces = Some(pieces),
                Err(be) => return Err(be),
            }
        }
        Ok(())
    })
    .ok_or_else(KernelError::invalid_handle)
}

fn closest_on_cached_pieces(
    p: P3,
    pieces: &[Piece],
    options: SearchOptions,
) -> Result<Closest, BevelError> {
    let probe = [point_piece(p, None)];
    let r = search_pairs(&probe, pieces, options)?;
    Ok(Closest {
        distance: r.distance,
        error_bound: r.error_bound,
        point: r.point_b,
        foot: r.foot_b,
        work: r.expansions,
    })
}

fn unit3_opt(v: P3) -> Option<P3> {
    let l = len3(v);
    if l > 0.0 {
        Some([v[0] / l, v[1] / l, v[2] / l])
    } else {
        None
    }
}

fn nudge_directions(shape: &BrepShape, foot: Foot) -> Vec<P3> {
    let mut out = NUDGE_DIRECTIONS.to_vec();
    let Some(vid) = foot.vertex_index() else {
        return out;
    };
    let at = shape.vertices[vid].p;
    let mut along: Vec<P3> = Vec::new();
    for e in &shape.edges {
        let other = if e.v0 == vid {
            Some(e.v1)
        } else if e.v1 == vid {
            Some(e.v0)
        } else {
            None
        };
        let Some(other) = other else {
            continue;
        };
        if other == vid {
            continue;
        }
        let w = shape.vertices[other].p;
        if let Some(d) = unit3_opt([w[0] - at[0], w[1] - at[1], w[2] - at[2]]) {
            along.push(d);
        }
    }
    for &d in &along {
        out.push(d);
        out.push([-d[0], -d[1], -d[2]]);
    }
    for i in 0..along.len() {
        for j in (i + 1)..along.len() {
            if let Some(u) = unit3_opt(cross3(along[i], along[j])) {
                out.push(u);
                out.push([-u[0], -u[1], -u[2]]);
            }
        }
    }
    out
}

fn inside_nearby_cached(
    shape: &BrepShape,
    pieces: &[Piece],
    p: P3,
    n: &Closest,
    options: SearchOptions,
    failure: BevelError,
) -> Result<bool, BevelError> {
    let clear = n.distance - n.error_bound;
    let directions = nudge_directions(shape, n.foot);
    for &k in &NUDGE_FRACTIONS {
        for &d in &directions {
            let q: P3 = [
                p[0] + d[0] * k * clear,
                p[1] + d[1] * k * clear,
                p[2] + d[2] * k * clear,
            ];
            let Ok(m) = closest_on_cached_pieces(q, pieces, options) else {
                continue;
            };
            if matches!(m.foot, Foot::Vertex { .. }) {
                continue;
            }
            if let Ok(inside) = inside_at(shape, q, &m) {
                return Ok(inside);
            }
        }
    }
    Err(failure)
}

fn signed_distance_cached(
    shape: &BrepShape,
    pieces: &[Piece],
    p: P3,
    options: SearchOptions,
) -> Result<SignedDistance, BevelError> {
    if !closed_shells(shape) {
        return brep_fail(
            BrepDetailCode::TolExceeded,
            "a closed shape (every edge used by two faces)",
            Some("\"reason\":\"containment-open-shape\""),
        );
    }
    let n = closest_on_cached_pieces(p, pieces, options)?;
    if n.distance <= shape.tol {
        return Ok(SignedDistance {
            value: 0.0,
            error_bound: n.error_bound,
            point: n.point,
            foot: n.foot,
        });
    }
    let inside = match inside_at(shape, p, &n) {
        Ok(v) => v,
        Err(err) if err.detail_json.contains("\"reason\":\"containment-vertex-foot\"") => {
            inside_nearby_cached(shape, pieces, p, &n, options, err)?
        }
        Err(err) => return Err(err),
    };
    Ok(SignedDistance {
        value: if inside { -n.distance } else { n.distance },
        error_bound: n.error_bound,
        point: n.point,
        foot: n.foot,
    })
}

fn shape_distance_cached(
    a: &BrepShape,
    pa: &[Piece],
    b: &BrepShape,
    pb: &[Piece],
    options: SearchOptions,
) -> Result<ShapeDistance, BevelError> {
    let touch = a.tol + b.tol;
    let opts = SearchOptions {
        stop_below: Some(options.stop_below.unwrap_or(touch)),
        ..options
    };
    let v = search_pairs(pa, pb, opts)?;
    if v.distance <= touch {
        return Ok(ShapeDistance {
            distance: 0.0,
            error_bound: v.error_bound,
            contact: Contact::Contact { gap: v.distance },
            point_a: v.point_a,
            point_b: v.point_b,
            foot_a: v.foot_a,
            foot_b: v.foot_b,
        });
    }
    if closed_shells(a) && closed_shells(b) {
        let a_in_b = signed_distance_cached(b, pb, v.point_a, SearchOptions::default())?.value
            < 0.0;
        let b_in_a = signed_distance_cached(a, pa, v.point_b, SearchOptions::default())?.value
            < 0.0;
        if a_in_b || b_in_a {
            return Ok(ShapeDistance {
                distance: 0.0,
                error_bound: v.error_bound,
                contact: Contact::Containment {
                    inner: if a_in_b {
                        ContainmentInner::A
                    } else {
                        ContainmentInner::B
                    },
                    clearance: v.distance,
                },
                point_a: v.point_a,
                point_b: v.point_b,
                foot_a: v.foot_a,
                foot_b: v.foot_b,
            });
        }
    }
    Ok(ShapeDistance {
        distance: v.distance,
        error_bound: v.error_bound,
        contact: Contact::Separate,
        point_a: v.point_a,
        point_b: v.point_b,
        foot_a: v.foot_a,
        foot_b: v.foot_b,
    })
}

fn boundary_samples_cached(roots: &[Piece], depth: usize) -> Vec<P3> {
    let mut out = Vec::new();
    let mut level: Vec<Piece> = roots.to_vec();
    for d in 0.. {
        for piece in &level {
            if piece.valid {
                out.push(piece.point);
            }
        }
        if d == depth {
            break;
        }
        let mut next = Vec::new();
        for piece in &level {
            if let Some(kids) = piece.split() {
                next.extend(kids);
            }
        }
        if next.is_empty() {
            break;
        }
        level = next;
    }
    out
}

struct CachedReach {
    depth: f64,
    point: Option<P3>,
    samples: usize,
    failed: usize,
}

fn reach_into_cached(
    of_roots: &[Piece],
    into: &BrepShape,
    into_pieces: &[Piece],
    margin: f64,
    depth: usize,
) -> CachedReach {
    let pts = boundary_samples_cached(of_roots, depth);
    let mut best = 0.0_f64;
    let mut at: Option<P3> = None;
    let mut failed = 0usize;
    for &p in &pts {
        match signed_distance_cached(into, into_pieces, p, SearchOptions::default()) {
            Ok(s) => {
                let certified = -s.value - s.error_bound;
                if certified > margin && certified > best {
                    best = certified;
                    at = Some(p);
                }
            }
            Err(_) => {
                failed += 1;
            }
        }
    }
    CachedReach {
        depth: best,
        point: at,
        samples: pts.len(),
        failed,
    }
}

fn clearance_cached(
    a: &BrepShape,
    pa: &[Piece],
    b: &BrepShape,
    pb: &[Piece],
    options: ClearanceOptions,
) -> Result<Clearance, BevelError> {
    if !closed_shells(a) || !closed_shells(b) {
        return brep_fail(
            BrepDetailCode::TolExceeded,
            "two closed solids",
            Some("\"reason\":\"clearance-open-shape\""),
        );
    }
    let v = shape_distance_cached(a, pa, b, pb, options.search)?;
    let gap = match v.contact {
        Contact::Separate => v.distance,
        Contact::Contact { gap } => gap,
        Contact::Containment { clearance, .. } => clearance,
    };
    match v.contact {
        Contact::Separate => {
            return Ok(Clearance {
                kind: ClearanceKind::Clear,
                gap,
                error_bound: v.error_bound,
                point_a: v.point_a,
                point_b: v.point_b,
                foot_a: v.foot_a,
                foot_b: v.foot_b,
                depth: 0.0,
                deepest: None,
                samples: 0,
            });
        }
        Contact::Containment { .. } => {
            return Ok(Clearance {
                kind: ClearanceKind::Contained,
                gap,
                error_bound: v.error_bound,
                point_a: v.point_a,
                point_b: v.point_b,
                foot_a: v.foot_a,
                foot_b: v.foot_b,
                depth: 0.0,
                deepest: None,
                samples: 0,
            });
        }
        Contact::Contact { .. } => {}
    }

    let level = options.sample_depth.unwrap_or(3);
    let margin = a.tol + b.tol;
    let ab = reach_into_cached(pa, b, pb, margin, level);
    let ba = reach_into_cached(pb, a, pa, margin, level);
    let samples = ab.samples + ba.samples;
    let (deeper, best) = if ab.depth >= ba.depth {
        (ClearanceOwner::A, &ab)
    } else {
        (ClearanceOwner::B, &ba)
    };
    if let Some(pt) = best.point {
        return Ok(Clearance {
            kind: ClearanceKind::Interfering,
            gap: 0.0,
            error_bound: v.error_bound,
            point_a: v.point_a,
            point_b: v.point_b,
            foot_a: v.foot_a,
            foot_b: v.foot_b,
            depth: best.depth,
            deepest: Some(DeepestSample {
                point: pt,
                of: deeper,
            }),
            samples,
        });
    }
    if ab.failed + ba.failed > 0 {
        return brep_fail(
            BrepDetailCode::TolExceeded,
            "every boundary sample signed",
            Some("\"reason\":\"clearance-unresolved\""),
        );
    }
    Ok(Clearance {
        kind: ClearanceKind::Touching,
        gap,
        error_bound: v.error_bound,
        point_a: v.point_a,
        point_b: v.point_b,
        foot_a: v.foot_a,
        foot_b: v.foot_b,
        depth: 0.0,
        deepest: None,
        samples,
    })
}

// ---- Payload Decoders & Runners -----------------------------------------------------------

fn decode_clearance_options(bytes: &[u8]) -> Result<ClearanceOptions, KernelError> {
    if bytes.is_empty() {
        return Ok(ClearanceOptions::default());
    }
    let mut r = BinReader::new(bytes);
    let flags = r.u32().ok_or_else(|| malformed("clearance"))?;
    let budget = r.u32().ok_or_else(|| malformed("clearance"))?;
    let sample_depth = r.u32().ok_or_else(|| malformed("clearance"))?;
    let _pad = r.u32().ok_or_else(|| malformed("clearance"))?;
    let tol = r.f64().ok_or_else(|| malformed("clearance"))?;
    let max_error = r.f64().ok_or_else(|| malformed("clearance"))?;
    let stop_below = r.f64().ok_or_else(|| malformed("clearance"))?;
    Ok(ClearanceOptions {
        search: SearchOptions {
            tol: ((flags & CLEARANCE_FLAG_TOL) != 0).then_some(tol),
            max_error: ((flags & CLEARANCE_FLAG_MAX_ERROR) != 0).then_some(max_error),
            stop_below: ((flags & CLEARANCE_FLAG_STOP_BELOW) != 0).then_some(stop_below),
            budget: ((flags & CLEARANCE_FLAG_BUDGET) != 0).then_some(budget as usize),
        },
        sample_depth: ((flags & CLEARANCE_FLAG_SAMPLE_DEPTH) != 0)
            .then_some(sample_depth as usize),
    })
}

fn run_clearance(a: u64, b: u64, payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let opts = decode_clearance_options(payload)?;
    let both_closed = with_brep_entries2(a, b, |ea, eb| {
        closed_shells(&ea.shape) && closed_shells(&eb.shape)
    })
    .ok_or_else(KernelError::invalid_handle)?;
    if !both_closed {
        return domain_result(
            brep_fail(
                BrepDetailCode::TolExceeded,
                "two closed solids",
                Some("\"reason\":\"clearance-open-shape\""),
            ),
            encode_clearance,
        );
    }
    if let Err(be) = ensure_cached_pieces(a)? {
        return Ok((1, serialize_bevel_err(&be)));
    }
    if b != a {
        if let Err(be) = ensure_cached_pieces(b)? {
            return Ok((1, serialize_bevel_err(&be)));
        }
    }
    let res = with_brep_entries2(a, b, |ea, eb| {
        let pa = ea.pieces.as_deref().unwrap_or(&[]);
        let pb = eb.pieces.as_deref().unwrap_or(&[]);
        run_counted(|| clearance_cached(&ea.shape, pa, &eb.shape, pb, opts))
    })
    .ok_or_else(KernelError::invalid_handle)?;
    domain_result(res, encode_clearance)
}

fn run_section_by_plane(handle: u64, payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(payload);
    let flags = r.u32().ok_or_else(|| malformed("section"))?;
    let resolution = r.u32().ok_or_else(|| malformed("section"))?;
    let origin = r.p3().ok_or_else(|| malformed("section"))?;
    let normal = r.p3().ok_or_else(|| malformed("section"))?;
    let flat_tol = r.f64().ok_or_else(|| malformed("section"))?;
    let plane = Plane { origin, normal };
    let opts = SectionOptions {
        resolution: ((flags & SECTION_FLAG_RESOLUTION) != 0).then_some(resolution as usize),
        flat_tol: ((flags & SECTION_FLAG_FLAT_TOL) != 0).then_some(flat_tol),
    };
    let res = with_brep_shape(handle, |shape| {
        run_counted(|| section_by_plane(shape, plane, opts))
    })
    .ok_or_else(KernelError::invalid_handle)?;
    domain_result(res, encode_plane_section)
}

fn run_silhouette(handle: u64, payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(payload);
    let cam_kind = r.u32().ok_or_else(|| malformed("silhouette"))?;
    let flags = r.u32().ok_or_else(|| malformed("silhouette"))?;
    let resolution = r.u32().ok_or_else(|| malformed("silhouette"))?;
    let edge_samples = r.u32().ok_or_else(|| malformed("silhouette"))?;
    let vec = r.p3().ok_or_else(|| malformed("silhouette"))?;
    let camera = match cam_kind {
        0 => Camera::Orthographic { direction: vec },
        1 => Camera::Perspective { eye: vec },
        _ => return Err(malformed("silhouette")),
    };
    let opts = SilhouetteOptions {
        resolution: ((flags & SIL_FLAG_RESOLUTION) != 0).then_some(resolution as usize),
        edge_samples: ((flags & SIL_FLAG_EDGE_SAMPLES) != 0).then_some(edge_samples as usize),
    };
    let res = with_brep_shape(handle, |shape| {
        run_counted(|| silhouette(shape, camera, opts))
    })
    .ok_or_else(KernelError::invalid_handle)?;
    domain_result(res, encode_silhouette)
}

fn run_contour_face(handle: u64, payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(payload);
    let face = r.u32().ok_or_else(|| malformed("contour_face"))? as usize;
    let res_n = r.u32().ok_or_else(|| malformed("contour_face"))? as usize;
    let field_kind = r.u32().ok_or_else(|| malformed("contour_face"))?;
    let _pad = r.u32().ok_or_else(|| malformed("contour_face"))?;
    let flat_tol = r.f64().ok_or_else(|| malformed("contour_face"))?;
    let p0 = r.p3().ok_or_else(|| malformed("contour_face"))?;
    let p1 = r.p3().ok_or_else(|| malformed("contour_face"))?;
    if field_kind > CONTOUR_FIELD_SPHERE {
        return Err(malformed("contour_face"));
    }

    let out = with_brep_shape(handle, |shape| {
        if face >= shape.faces.len() {
            return brep_fail(
                BrepDetailCode::IndexRange,
                "a face index inside the shape",
                Some(&format!("\"reason\":\"contour-index\",\"face\":{face}")),
            );
        }
        if !(2..=1024).contains(&res_n) {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "an integer resolution in [2, 1024]",
                Some("\"reason\":\"contour-resolution\""),
            );
        }
        let surface = &shape.surfaces[shape.faces[face].surface];
        let trim = trim_index_of(shape, face)?;
        let fc = run_counted(|| match field_kind {
            CONTOUR_FIELD_PLANE => contour_face(
                face,
                surface,
                &trim,
                |u, v| {
                    let p = surface_point(surface, u, v);
                    dot3(sub3(p, p0), p1)
                },
                res_n,
                flat_tol,
            ),
            CONTOUR_FIELD_ORTHO_FACING => contour_face(
                face,
                surface,
                &trim,
                |u, v| {
                    let n = surface_normal(surface, u, v);
                    let lw = len3(p0);
                    dot3(n, p0) / if lw != 0.0 && !lw.is_nan() { lw } else { 1.0 }
                },
                res_n,
                flat_tol,
            ),
            CONTOUR_FIELD_PERSP_FACING => contour_face(
                face,
                surface,
                &trim,
                |u, v| {
                    let p = surface_point(surface, u, v);
                    let w = sub3(p, p0);
                    let n = surface_normal(surface, u, v);
                    let lw = len3(w);
                    dot3(n, w) / if lw != 0.0 && !lw.is_nan() { lw } else { 1.0 }
                },
                res_n,
                flat_tol,
            ),
            CONTOUR_FIELD_LINEAR_UV => {
                contour_face(face, surface, &trim, |u, v| p0[0] * u + p0[1] * v + p0[2], res_n, flat_tol)
            }
            CONTOUR_FIELD_SPHERE => contour_face(
                face,
                surface,
                &trim,
                |u, v| dist3(surface_point(surface, u, v), p0) - p1[0],
                res_n,
                flat_tol,
            ),
            _ => unreachable!(),
        });
        Ok(fc)
    })
    .ok_or_else(KernelError::invalid_handle)?;
    domain_result(out, encode_face_contours)
}

fn run_stitch(payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(payload);
    let op_id = r.u32().ok_or_else(|| malformed("stitch"))?;
    let count = r.u32().ok_or_else(|| malformed("stitch"))? as usize;
    let eps = r.f64().ok_or_else(|| malformed("stitch"))?;
    match op_id {
        STITCH_OP_STITCH => {
            let mut curves = Vec::with_capacity(count.min(r.remaining() / 16));
            for _ in 0..count {
                curves.push(read_face_curve(&mut r).ok_or_else(|| malformed("stitch"))?);
            }
            let joined = run_counted(|| stitch(&curves, eps));
            Ok((0, encode_joined_curves(&joined)))
        }
        STITCH_OP_JOIN_BRANCHES => {
            let mut branches = Vec::with_capacity(count.min(r.remaining() / 64));
            for _ in 0..count {
                let closed = match r.u32().ok_or_else(|| malformed("join_branches"))? {
                    0 => false,
                    1 => true,
                    _ => return Err(malformed("join_branches")),
                };
                let has_stops = r.u32().ok_or_else(|| malformed("join_branches"))?;
                let stop0_len = r.u32().ok_or_else(|| malformed("join_branches"))? as usize;
                let stop1_len = r.u32().ok_or_else(|| malformed("join_branches"))? as usize;
                let e0 = r.p3().ok_or_else(|| malformed("join_branches"))?;
                let e1 = r.p3().ok_or_else(|| malformed("join_branches"))?;
                let s0 = r.utf8(stop0_len).ok_or_else(|| malformed("join_branches"))?;
                let s1 = r.utf8(stop1_len).ok_or_else(|| malformed("join_branches"))?;
                r.align8().ok_or_else(|| malformed("join_branches"))?;
                let stops = if has_stops != 0 {
                    Some([s0, s1])
                } else {
                    None
                };
                branches.push(JoinBranch {
                    closed,
                    ends: [e0, e1],
                    stops,
                });
            }
            let chains = run_counted(|| join_branches(&branches, eps));
            Ok((0, encode_joined_chains(&chains)))
        }
        _ => Err(malformed("stitch")),
    }
}

fn read_ssi_face(r: &mut BinReader<'_>) -> Option<SsiFace> {
    let has_bounds = r.u32()?;
    let pad = r.u32()?;
    if pad != 0 {
        return None;
    }
    let u0 = r.f64()?;
    let u1 = r.f64()?;
    let v0 = r.f64()?;
    let v1 = r.f64()?;
    let surface = read_surface_record(r)?;
    let bounds: Option<ParamBox> = if has_bounds != 0 {
        Some([[u0, u1], [v0, v1]])
    } else {
        None
    };
    Some(SsiFace { surface, bounds })
}

fn run_ssi_faces(payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(payload);
    let flags = r.u32().ok_or_else(|| malformed("ssi_faces"))?;
    let max_steps = r.u32().ok_or_else(|| malformed("ssi_faces"))?;
    let tol = r.f64().ok_or_else(|| malformed("ssi_faces"))?;
    let min_angle = r.f64().ok_or_else(|| malformed("ssi_faces"))?;
    let seed_resolution = r.f64().ok_or_else(|| malformed("ssi_faces"))?;
    let sag = r.f64().ok_or_else(|| malformed("ssi_faces"))?;
    let fa = read_ssi_face(&mut r).ok_or_else(|| malformed("ssi_faces"))?;
    let fb = read_ssi_face(&mut r).ok_or_else(|| malformed("ssi_faces"))?;

    let opts = SsiOptions {
        tol: ((flags & SSI_FLAG_TOL) != 0).then_some(tol),
        min_angle: ((flags & SSI_FLAG_MIN_ANGLE) != 0).then_some(min_angle),
        seed_resolution: ((flags & SSI_FLAG_SEED_RESOLUTION) != 0).then_some(seed_resolution),
        sag: ((flags & SSI_FLAG_SAG) != 0).then_some(sag),
        max_steps: ((flags & SSI_FLAG_MAX_STEPS) != 0).then_some(max_steps as usize),
    };
    let opt_ref = (flags != 0).then_some(&opts);
    let res = run_counted(|| intersect_faces(&fa, &fb, opt_ref));
    domain_result(res, encode_ssi_result)
}

fn run_intersect_surfaces(payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(payload);
    let flags = r.u32().ok_or_else(|| malformed("intersect_surfaces"))?;
    let id_a = r.u32().ok_or_else(|| malformed("intersect_surfaces"))? as usize;
    let id_b = r.u32().ok_or_else(|| malformed("intersect_surfaces"))? as usize;
    let pad = r.u32().ok_or_else(|| malformed("intersect_surfaces"))?;
    if pad != 0 {
        return Err(malformed("intersect_surfaces"));
    }
    let tol = r.f64().ok_or_else(|| malformed("intersect_surfaces"))?;
    let window_c = r.p3().ok_or_else(|| malformed("intersect_surfaces"))?;
    let window_r = r.f64().ok_or_else(|| malformed("intersect_surfaces"))?;
    let surface_a = read_surface_record(&mut r).ok_or_else(|| malformed("intersect_surfaces"))?;
    let surface_b = read_surface_record(&mut r).ok_or_else(|| malformed("intersect_surfaces"))?;

    let opts = IntersectOptions {
        window: ((flags & INTERSECT_FLAG_WINDOW) != 0).then_some(IntersectionWindow {
            c: window_c,
            r: window_r,
        }),
        ids: ((flags & INTERSECT_FLAG_IDS) != 0).then_some([id_a, id_b]),
    };
    let opt_ref = (flags != 0).then_some(&opts);
    let res = run_counted(|| intersect_surfaces(&surface_a, &surface_b, tol, opt_ref));
    domain_result(res, encode_surface_intersection)
}

fn run_cut_branch(payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(payload);
    let flags = r.u32().ok_or_else(|| malformed("cut_branch"))?;
    let samples = r.u32().ok_or_else(|| malformed("cut_branch"))? as usize;
    let tol = r.f64().ok_or_else(|| malformed("cut_branch"))?;
    let surface_a = read_surface_record(&mut r).ok_or_else(|| malformed("cut_branch"))?;
    let surface_b = read_surface_record(&mut r).ok_or_else(|| malformed("cut_branch"))?;
    let closed = match r.u32().ok_or_else(|| malformed("cut_branch"))? {
        0 => false,
        1 => true,
        _ => return Err(malformed("cut_branch")),
    };
    let receipt_kind = r.u32().ok_or_else(|| malformed("cut_branch"))?;
    let t0 = r.f64().ok_or_else(|| malformed("cut_branch"))?;
    let t1 = r.f64().ok_or_else(|| malformed("cut_branch"))?;
    let receipt_bound = r.f64().ok_or_else(|| malformed("cut_branch"))?;
    let receipt = match receipt_kind {
        0 => IntersectionReceipt::ClosedForm,
        1 => IntersectionReceipt::Bound {
            bound: receipt_bound,
        },
        _ => return Err(malformed("cut_branch")),
    };
    let curve = read_curve_record(&mut r).ok_or_else(|| malformed("cut_branch"))?;
    let on_a = read_branch_pcurve(&mut r, &surface_a, &curve)
        .ok_or_else(|| malformed("cut_branch"))?;
    let on_b = read_branch_pcurve(&mut r, &surface_b, &curve)
        .ok_or_else(|| malformed("cut_branch"))?;

    let branch = IntersectionBranch {
        curve,
        t0,
        t1,
        closed,
        on_a,
        on_b,
        receipt,
    };
    let out = run_counted(|| {
        if (flags & CUT_BRANCH_FLAG_SAMPLES) != 0 {
            cut_branch_with_samples(&surface_a, &surface_b, &branch, tol, samples)
        } else {
            cut_branch(&surface_a, &surface_b, &branch, tol)
        }
    });
    Ok((0, encode_branch_spans(out)))
}

// ---- Scalar C-ABI Exports: Exact Queries (11) ---------------------------------------------

#[no_mangle]
pub extern "C" fn mk_brep_q_closest_on_face(
    handle: u64,
    face: u32,
    px: f64,
    py: f64,
    pz: f64,
) -> i32 {
    finish_status((|| {
        let res = with_brep_shape(handle, |shape| {
            run_counted(|| {
                closest_on_face(shape, face as usize, [px, py, pz], SearchOptions::default())
            })
        })
        .ok_or_else(KernelError::invalid_handle)?;
        domain_result(res, encode_closest)
    })())
}

#[no_mangle]
pub extern "C" fn mk_brep_q_closest_on_edge(
    handle: u64,
    edge: u32,
    px: f64,
    py: f64,
    pz: f64,
) -> i32 {
    finish_status((|| {
        let res = with_brep_shape(handle, |shape| {
            run_counted(|| {
                closest_on_edge(shape, edge as usize, [px, py, pz], SearchOptions::default())
            })
        })
        .ok_or_else(KernelError::invalid_handle)?;
        domain_result(res, encode_closest)
    })())
}

#[no_mangle]
pub extern "C" fn mk_brep_q_closest_on_shape(
    handle: u64,
    px: f64,
    py: f64,
    pz: f64,
    tol: f64,
) -> i32 {
    finish_status((|| {
        if let Err(be) = ensure_cached_pieces(handle)? {
            return Ok((1, serialize_bevel_err(&be)));
        }
        let opts = tol_search_options(tol);
        let res = with_brep_entry_mut(handle, |entry| {
            let pieces = entry.pieces.as_deref().unwrap_or(&[]);
            run_counted(|| closest_on_cached_pieces([px, py, pz], pieces, opts))
        })
        .ok_or_else(KernelError::invalid_handle)?;
        domain_result(res, encode_closest)
    })())
}

#[no_mangle]
pub extern "C" fn mk_brep_q_signed_distance(
    handle: u64,
    px: f64,
    py: f64,
    pz: f64,
    tol: f64,
) -> i32 {
    finish_status((|| {
        let is_closed = with_brep_shape(handle, closed_shells)
            .ok_or_else(KernelError::invalid_handle)?;
        if !is_closed {
            return domain_result(
                brep_fail(
                    BrepDetailCode::TolExceeded,
                    "a closed shape (every edge used by two faces)",
                    Some("\"reason\":\"containment-open-shape\""),
                ),
                encode_signed_distance,
            );
        }
        if let Err(be) = ensure_cached_pieces(handle)? {
            return Ok((1, serialize_bevel_err(&be)));
        }
        let opts = tol_search_options(tol);
        let res = with_brep_entry_mut(handle, |entry| {
            let pieces = entry.pieces.as_deref().unwrap_or(&[]);
            run_counted(|| signed_distance_cached(&entry.shape, pieces, [px, py, pz], opts))
        })
        .ok_or_else(KernelError::invalid_handle)?;
        domain_result(res, encode_signed_distance)
    })())
}

#[no_mangle]
pub extern "C" fn mk_brep_q_shape_lower_bound(a: u64, b: u64) -> i32 {
    finish_status((|| {
        if let Err(be) = ensure_cached_pieces(a)? {
            return Ok((1, serialize_bevel_err(&be)));
        }
        if b != a {
            if let Err(be) = ensure_cached_pieces(b)? {
                return Ok((1, serialize_bevel_err(&be)));
            }
        }
        let lb = with_brep_entries2(a, b, |ea, eb| {
            let pa = ea.pieces.as_deref().unwrap_or(&[]);
            let pb = eb.pieces.as_deref().unwrap_or(&[]);
            run_counted(|| {
                let mut best = f64::INFINITY;
                for x in pa {
                    for y in pb {
                        let d = obb_distance(&x.bound, &y.bound);
                        if d < best {
                            best = d;
                        }
                    }
                }
                best
            })
        })
        .ok_or_else(KernelError::invalid_handle)?;
        Ok((0, lb.to_bits().to_le_bytes().to_vec()))
    })())
}

#[no_mangle]
pub extern "C" fn mk_brep_q_shape_distance(a: u64, b: u64, tol: f64) -> i32 {
    finish_status((|| {
        if let Err(be) = ensure_cached_pieces(a)? {
            return Ok((1, serialize_bevel_err(&be)));
        }
        if b != a {
            if let Err(be) = ensure_cached_pieces(b)? {
                return Ok((1, serialize_bevel_err(&be)));
            }
        }
        let opts = tol_search_options(tol);
        let res = with_brep_entries2(a, b, |ea, eb| {
            let pa = ea.pieces.as_deref().unwrap_or(&[]);
            let pb = eb.pieces.as_deref().unwrap_or(&[]);
            run_counted(|| shape_distance_cached(&ea.shape, pa, &eb.shape, pb, opts))
        })
        .ok_or_else(KernelError::invalid_handle)?;
        domain_result(res, encode_shape_distance)
    })())
}

#[no_mangle]
pub extern "C" fn mk_brep_q_clearance(
    a: u64,
    b: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    let payload = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_clearance(a, b, payload))
}

#[no_mangle]
pub extern "C" fn mk_brep_q_section_by_plane(
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    let payload = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_section_by_plane(handle, payload))
}

#[no_mangle]
pub extern "C" fn mk_brep_q_silhouette(
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    let payload = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_silhouette(handle, payload))
}

#[no_mangle]
pub extern "C" fn mk_brep_q_contour_face(
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    let payload = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_contour_face(handle, payload))
}

#[no_mangle]
pub extern "C" fn mk_brep_q_stitch(payload_ptr: u32, payload_len: u32) -> i32 {
    let payload = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_stitch(payload))
}

// ---- Scalar C-ABI Exports: SSI, Surface Intersect & Trim (5) ------------------------------

#[no_mangle]
pub extern "C" fn mk_brep_q_ssi_faces(payload_ptr: u32, payload_len: u32) -> i32 {
    let payload = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_ssi_faces(payload))
}

#[no_mangle]
pub extern "C" fn mk_brep_q_intersect_surfaces(payload_ptr: u32, payload_len: u32) -> i32 {
    let payload = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_intersect_surfaces(payload))
}

#[no_mangle]
pub extern "C" fn mk_brep_q_classify_on_face(
    handle: u64,
    face: u32,
    has_band: u32,
    band: f64,
    px: f64,
    py: f64,
    pz: f64,
    has_uv: u32,
    u: f64,
    v: f64,
) -> i32 {
    finish_status((|| {
        let face_idx = face as usize;
        let band_opt = (has_band != 0).then_some(band);
        let uv_opt = (has_uv != 0).then_some([u, v]);
        let res = with_brep_shape(handle, |shape| {
            if face_idx >= shape.faces.len() {
                return brep_fail(
                    BrepDetailCode::IndexRange,
                    "a face index inside the shape",
                    Some(&format!("\"reason\":\"trim-index\",\"face\":{face_idx}")),
                );
            }
            let cls = run_counted(|| {
                let trim = face_trim(shape, face_idx, band_opt);
                classify_on_face(&trim, [px, py, pz], uv_opt)
            });
            Ok(cls)
        })
        .ok_or_else(KernelError::invalid_handle)?;
        domain_result(res, |cls| {
            let id: u32 = match cls {
                TrimClass::In => 0,
                TrimClass::Out => 1,
                TrimClass::On => 2,
            };
            id.to_le_bytes().to_vec()
        })
    })())
}

#[no_mangle]
pub extern "C" fn mk_brep_q_boundary_distance(
    handle: u64,
    face: u32,
    has_band: u32,
    band: f64,
    px: f64,
    py: f64,
    pz: f64,
    seed: f64,
) -> i32 {
    finish_status((|| {
        let face_idx = face as usize;
        let band_opt = (has_band != 0).then_some(band);
        let res = with_brep_shape(handle, |shape| {
            if face_idx >= shape.faces.len() {
                return brep_fail(
                    BrepDetailCode::IndexRange,
                    "a face index inside the shape",
                    Some(&format!("\"reason\":\"trim-index\",\"face\":{face_idx}")),
                );
            }
            let d = run_counted(|| {
                let trim = face_trim(shape, face_idx, band_opt);
                boundary_distance(&trim, [px, py, pz], seed)
            });
            Ok(d)
        })
        .ok_or_else(KernelError::invalid_handle)?;
        domain_result(res, |d| d.to_bits().to_le_bytes().to_vec())
    })())
}

#[no_mangle]
pub extern "C" fn mk_brep_q_cut_branch(payload_ptr: u32, payload_len: u32) -> i32 {
    let payload = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_cut_branch(payload))
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::{insert_brep_shape, mk_brep_free};
    use crate::RT;
    use forgeax_modeling_kernel::brep::build::{
        build_box, build_sphere, BoxOptions, SphereOptions,
    };
    use forgeax_modeling_kernel::brep::surfaces::make_frame;

    fn last_blob() -> Vec<u8> {
        RT.with(|rt| rt.borrow().last_blob.clone())
    }

    fn write_surface(w: &mut BinWriter, s: &Surface) {
        match s {
            Surface::Plane { frame } => {
                w.push_u32(0);
                w.push_u32(0);
                w.push_frame(*frame);
            }
            Surface::Cylinder { frame, radius } => {
                w.push_u32(1);
                w.push_u32(0);
                w.push_frame(*frame);
                w.push_f64(*radius);
            }
            Surface::Sphere { frame, radius } => {
                w.push_u32(2);
                w.push_u32(0);
                w.push_frame(*frame);
                w.push_f64(*radius);
            }
            Surface::Cone {
                frame,
                radius,
                half_angle,
            } => {
                w.push_u32(3);
                w.push_u32(0);
                w.push_frame(*frame);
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
                w.push_frame(*frame);
                w.push_f64(*major);
                w.push_f64(*minor);
            }
            Surface::Nurbs(ns) => {
                w.push_u8(5);
                w.push_u8(u8::from(ns.weights.is_some()));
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
                if let Some(ws) = &ns.weights {
                    for &wt in ws {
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

    fn make_box_handle(origin: P3, size: P3) -> u64 {
        let shape = build_box(&BoxOptions {
            size,
            tol: None,
            max_tol: None,
            frame: Some(make_frame(origin, [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]))),
            label: None,
            role: None,
        })
        .unwrap();
        insert_brep_shape(shape)
    }

    fn make_sphere_handle(center: P3, radius: f64) -> u64 {
        let shape = build_sphere(&SphereOptions {
            radius,
            tol: None,
            max_tol: None,
            frame: Some(make_frame(center, [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]))),
            label: None,
            role: None,
        })
        .unwrap();
        insert_brep_shape(shape)
    }

    #[test]
    fn distance_signed_distance_clearance_and_piece_caching_roundtrip() {
        let h_a = make_box_handle([0.0, 0.0, 0.0], [2.0, 2.0, 2.0]);
        let h_clear = make_box_handle([4.0, 0.0, 0.0], [2.0, 2.0, 2.0]);
        let h_inter = make_box_handle([1.5, 0.0, 0.0], [2.0, 2.0, 2.0]);

        // Closest on face 0 (+X at x = 1) & edge 0
        assert_eq!(mk_brep_q_closest_on_face(h_a, 0, 4.0, 0.0, 0.0), 0);
        let blob = last_blob();
        assert_eq!(blob.len(), 96);
        let dist_f = BinReader::new(&blob).f64().unwrap();
        assert!((dist_f - 3.0).abs() < 1e-8);

        assert_eq!(mk_brep_q_closest_on_edge(h_a, 0, 0.0, 0.0, -4.0), 0);
        assert_eq!(last_blob().len(), 96);

        // Out-of-range face returns status 1 + JSON BevelError
        assert_eq!(mk_brep_q_closest_on_face(h_a, 99, 0.0, 0.0, 0.0), 1);
        assert!(String::from_utf8(last_blob())
            .unwrap()
            .contains("brep-index-range"));

        // Closest on shape populates entry.pieces cache
        assert!(with_brep_entry_mut(h_a, |e| e.pieces.is_none()).unwrap());
        assert_eq!(mk_brep_q_closest_on_shape(h_a, 4.0, 0.0, 0.0, 0.0), 0);
        assert!(with_brep_entry_mut(h_a, |e| e.pieces.is_some()).unwrap());
        let d_shape = BinReader::new(&last_blob()).f64().unwrap();
        assert!((d_shape - 3.0).abs() < 1e-8);

        // Signed distance (inside negative, outside positive, corner vertex nudge)
        assert_eq!(mk_brep_q_signed_distance(h_a, 0.0, 0.0, 0.0, 0.0), 0);
        let sd_in = BinReader::new(&last_blob()).f64().unwrap();
        assert!((sd_in - (-1.0)).abs() < 1e-8);

        assert_eq!(mk_brep_q_signed_distance(h_a, 2.0, 2.0, 2.0, 0.0), 0);
        let sd_corner = BinReader::new(&last_blob()).f64().unwrap();
        assert!((sd_corner - 3.0_f64.sqrt()).abs() < 1e-8);

        // Shape lower bound + shape distance + clearance (clear & interfering)
        assert_eq!(mk_brep_q_shape_lower_bound(h_a, h_clear), 0);
        let lb = BinReader::new(&last_blob()).f64().unwrap();
        assert!((lb - 2.0).abs() < 1e-6);

        assert_eq!(mk_brep_q_shape_distance(h_a, h_clear, 0.0), 0);
        let sd_blob = last_blob();
        let mut r = BinReader::new(&sd_blob);
        assert!((r.f64().unwrap() - 2.0).abs() < 1e-8);
        let _eb = r.f64().unwrap();
        assert_eq!(r.u32().unwrap(), 0); // Separate

        let (st, c_clear) = run_clearance(h_a, h_clear, &[]).unwrap();
        assert_eq!(st, 0);
        assert_eq!(BinReader::new(&c_clear).u32().unwrap(), 0); // Clear

        let (st, c_inter) = run_clearance(h_a, h_inter, &[]).unwrap();
        assert_eq!(st, 0);
        let mut cr = BinReader::new(&c_inter);
        assert_eq!(cr.u32().unwrap(), 2); // Interfering
        let _samples = cr.u32().unwrap();
        assert_eq!(cr.u32().unwrap(), 1); // has_deepest

        // Same-handle query (a == b) does not panic or alias
        assert_eq!(mk_brep_q_shape_lower_bound(h_a, h_a), 0);
        assert_eq!(BinReader::new(&last_blob()).f64().unwrap(), 0.0);

        for h in [h_a, h_clear, h_inter] {
            assert_eq!(mk_brep_free(h), 0);
        }
    }

    #[test]
    fn section_silhouette_contour_and_stitch_roundtrip() {
        let h_box = make_box_handle([0.0, 0.0, 0.0], [2.0, 2.0, 2.0]);
        let h_sp = make_sphere_handle([0.0, 0.0, 0.0], 2.0);

        // Section by plane z = 0 across box
        let mut sw = BinWriter::with_capacity(64);
        sw.push_u32(SECTION_FLAG_RESOLUTION);
        sw.push_u32(16);
        sw.push_p3([0.0, 0.0, 0.0]);
        sw.push_p3([0.0, 0.0, 1.0]);
        sw.push_f64(0.0);
        let (st, sblob) = run_section_by_plane(h_box, &sw.finish()).unwrap();
        assert_eq!(st, 0);
        let mut sr = BinReader::new(&sblob);
        let _po = sr.p3().unwrap();
        let _pn = sr.p3().unwrap();
        let residual = sr.f64().unwrap();
        let _chord = sr.f64().unwrap();
        let n_curves = sr.u32().unwrap();
        let n_cop = sr.u32().unwrap();
        assert!(residual < 1e-10);
        assert_eq!(n_curves, 1);
        assert_eq!(n_cop, 0);

        // Silhouette of sphere (orthographic along -Z)
        let mut silw = BinWriter::with_capacity(40);
        silw.push_u32(0); // Orthographic
        silw.push_u32(SIL_FLAG_RESOLUTION | SIL_FLAG_EDGE_SAMPLES);
        silw.push_u32(24);
        silw.push_u32(8);
        silw.push_p3([0.0, 0.0, -1.0]);
        let (st, silblob) = run_silhouette(h_sp, &silw.finish()).unwrap();
        assert_eq!(st, 0);
        let mut silr = BinReader::new(&silblob);
        assert!(silr.f64().unwrap() < 1e-10);
        assert!(silr.u32().unwrap() >= 1);

        // Contour face on sphere with plane z = 0
        let mut cw = BinWriter::with_capacity(80);
        cw.push_u32(0); // face 0
        cw.push_u32(24); // res
        cw.push_u32(CONTOUR_FIELD_PLANE);
        cw.push_u32(0);
        cw.push_f64(1e-6);
        cw.push_p3([0.0, 0.0, 0.0]);
        cw.push_p3([0.0, 0.0, 1.0]);
        let (st, cblob) = run_contour_face(h_sp, &cw.finish()).unwrap();
        assert_eq!(st, 0);
        let mut cr = BinReader::new(&cblob);
        assert_eq!(cr.u32().unwrap(), 0); // not flat
        assert!(cr.u32().unwrap() >= 1);

        // Stitch: closed triangle across 3 faces
        let mut stw = BinWriter::with_capacity(256);
        stw.push_u32(STITCH_OP_STITCH);
        stw.push_u32(3);
        stw.push_f64(1e-6);
        let tri = [
            FaceCurve {
                face: 0,
                uv: vec![],
                points: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
                closed: false,
            },
            FaceCurve {
                face: 1,
                uv: vec![],
                points: vec![[1.0, 0.0, 0.0], [0.5, 1.0, 0.0]],
                closed: false,
            },
            FaceCurve {
                face: 2,
                uv: vec![],
                points: vec![[0.5, 1.0, 0.0], [0.0, 0.0, 0.0]],
                closed: false,
            },
        ];
        for c in &tri {
            write_face_curve(&mut stw, c);
        }
        let (st, jblob) = run_stitch(&stw.finish()).unwrap();
        assert_eq!(st, 0);
        let mut jr = BinReader::new(&jblob);
        assert_eq!(jr.u32().unwrap(), 1); // 1 joined curve
        assert_eq!(jr.u32().unwrap(), 0);
        assert_eq!(jr.u32().unwrap(), 1); // closed

        // join_branches: 2-branch loop
        let mut jbw = BinWriter::with_capacity(256);
        jbw.push_u32(STITCH_OP_JOIN_BRANCHES);
        jbw.push_u32(2);
        jbw.push_f64(1e-6);
        for ends in [
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
            [[1.0, 0.0, 0.0], [0.0, 0.0, 0.0]],
        ] {
            jbw.push_u32(0); // not closed
            jbw.push_u32(0); // no stops
            jbw.push_u32(0);
            jbw.push_u32(0);
            jbw.push_p3(ends[0]);
            jbw.push_p3(ends[1]);
        }
        let (st, jcblob) = run_stitch(&jbw.finish()).unwrap();
        assert_eq!(st, 0);
        let mut jcr = BinReader::new(&jcblob);
        assert_eq!(jcr.u32().unwrap(), 1); // 1 chain
        assert_eq!(jcr.u32().unwrap(), 0);
        assert_eq!(jcr.u32().unwrap(), 1); // closed
        assert_eq!(jcr.u32().unwrap(), 2); // 2 branches

        assert_eq!(mk_brep_free(h_box), 0);
        assert_eq!(mk_brep_free(h_sp), 0);
    }

    #[test]
    fn ssi_intersect_trim_and_cut_branch_roundtrip() {
        // 1. intersect_surfaces + cut_branch: oblique plane x cylinder
        let plane = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.6, 0.8], Some([1.0, 0.0, 0.0])),
        };
        let cyl = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        let mut iw = BinWriter::with_capacity(512);
        iw.push_u32(0); // flags
        iw.push_u32(0);
        iw.push_u32(1);
        iw.push_u32(0);
        iw.push_f64(1e-6);
        iw.push_p3([0.0, 0.0, 0.0]);
        iw.push_f64(0.0);
        write_surface(&mut iw, &plane);
        write_surface(&mut iw, &cyl);
        let (st, iblob) = run_intersect_surfaces(&iw.finish()).unwrap();
        assert_eq!(st, 0);
        let mut ir = BinReader::new(&iblob);
        assert_eq!(ir.u32().unwrap(), 1); // 1 branch
        assert_eq!(ir.u32().unwrap(), 0); // 0 partials

        // Feed the exact serialized branch tail straight into cut_branch!
        let branch_tail = &iblob[8..];
        let mut cbw = BinWriter::with_capacity(512 + branch_tail.len());
        cbw.push_u32(0); // default samples
        cbw.push_u32(0);
        cbw.push_f64(1e-6);
        write_surface(&mut cbw, &plane);
        write_surface(&mut cbw, &cyl);
        cbw.buf.extend_from_slice(branch_tail);
        let (st, cbblob) = run_cut_branch(&cbw.finish()).unwrap();
        assert_eq!(st, 0);
        let mut cbr = BinReader::new(&cbblob);
        assert_eq!(cbr.u32().unwrap(), 1); // 1 u-seam cut on cylinder
        assert_eq!(cbr.u32().unwrap(), 2); // 2 spans

        // 2. ssi_faces: bilinear NURBS plane z = 0 vs analytic sphere radius 1
        let ns = Surface::Nurbs(NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [-2.0, -2.0, 0.0],
                [-2.0, 2.0, 0.0],
                [2.0, -2.0, 0.0],
                [2.0, 2.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        });
        let sp = Surface::Sphere {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 1.0,
        };
        let mut ssiw = BinWriter::with_capacity(512);
        ssiw.push_u32(SSI_FLAG_TOL);
        ssiw.push_u32(0);
        ssiw.push_f64(1e-5);
        ssiw.push_f64(0.0);
        ssiw.push_f64(0.0);
        ssiw.push_f64(0.0);
        // face A (no bounds)
        ssiw.push_u32(0);
        ssiw.push_u32(0);
        for _ in 0..4 {
            ssiw.push_f64(0.0);
        }
        write_surface(&mut ssiw, &ns);
        // face B (no bounds)
        ssiw.push_u32(0);
        ssiw.push_u32(0);
        for _ in 0..4 {
            ssiw.push_f64(0.0);
        }
        write_surface(&mut ssiw, &sp);
        let (st, ssiblob) = run_ssi_faces(&ssiw.finish()).unwrap();
        assert_eq!(st, 0);
        let mut ssir = BinReader::new(&ssiblob);
        assert_eq!(ssir.u32().unwrap(), 0); // Status Ok
        assert_eq!(ssir.u32().unwrap(), 1); // 1 closed circle branch
        assert_eq!(ssir.u32().unwrap(), 0); // 0 issues

        // 3. classify_on_face & boundary_distance on box face 0 (+X at x = 1, y,z in [-1, 1])
        let h_box = make_box_handle([0.0, 0.0, 0.0], [2.0, 2.0, 2.0]);
        // Center of +X face [1, 0, 0] is In (0)
        assert_eq!(
            mk_brep_q_classify_on_face(h_box, 0, 0, 0.0, 1.0, 0.0, 0.0, 0, 0.0, 0.0),
            0
        );
        assert_eq!(BinReader::new(&last_blob()).u32().unwrap(), 0);
        // Far outside [1, 5, 0] is Out (1)
        assert_eq!(
            mk_brep_q_classify_on_face(h_box, 0, 0, 0.0, 1.0, 5.0, 0.0, 0, 0.0, 0.0),
            0
        );
        assert_eq!(BinReader::new(&last_blob()).u32().unwrap(), 1);
        // On edge [1, 1, 0] is On (2)
        assert_eq!(
            mk_brep_q_classify_on_face(h_box, 0, 0, 0.0, 1.0, 1.0, 0.0, 0, 0.0, 0.0),
            0
        );
        assert_eq!(BinReader::new(&last_blob()).u32().unwrap(), 2);
        // Boundary distance from center [1, 0, 0] to boundary of 2x2 face is 1.0
        assert_eq!(
            mk_brep_q_boundary_distance(h_box, 0, 0, 0.0, 1.0, 0.0, 0.0, 10.0),
            0
        );
        let bd = BinReader::new(&last_blob()).f64().unwrap();
        assert!((bd - 1.0).abs() < 1e-10);

        assert_eq!(mk_brep_free(h_box), 0);
    }
}
