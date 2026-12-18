//! Platform-independent binary RPC adapter for the exact B-Rep solid/surface kernel:
//! generational `ProtocolRuntime.brep_shapes` arena, FXBR v1 and canonical JSON (`forgeax-brep` v1)
//! wire codecs, deterministic operation counters, structural & geometric validation, closed-form
//! measurement, declarative face selection, rigid transforms, analytic primitive builders,
//! cross-edge continuity, feature constraints, NURBS diagnostic patch extraction, direct
//! topological edits, bounded-tolerance healing, and edge/polygon/chord splits.

use std::fmt::Write as _;

use forgeax_modeling_kernel::arena::Handle;
use forgeax_modeling_kernel::brep::build::{
    build_box, build_cone, build_cylinder, build_extrude, build_revolve, build_sphere, build_torus,
    BoxOptions, BuildOptions, ConeOptions, CylinderOptions, ExtrudeOptions, RevolveOptions,
    SphereOptions, TorusOptions,
};
use forgeax_modeling_kernel::brep::continuity::ContinuityOptions;
use forgeax_modeling_kernel::brep::feature_constraints::derive_feature_constraints_with_options;
use forgeax_modeling_kernel::brep::ops::{count_ops, OpCounts};
use forgeax_modeling_kernel::brep::select::{
    face_reference, select_face, select_faces, FaceQuery, NearQuery, NormalQuery,
};
use forgeax_modeling_kernel::brep::structure::structure_error;
use forgeax_modeling_kernel::brep::transform::{transform_shape, Placement};
use forgeax_modeling_kernel::brep::types::{
    BrepShape, Coedge, Curve, Edge, Face, Frame, Loop, PCurve, Shell, Surface, SurfaceKind, Vertex,
};
use forgeax_modeling_kernel::brep::validate::{validate_with_options, ValidationOptions};
use forgeax_modeling_kernel::brep::vec::{P2, P3};
use forgeax_modeling_kernel::brep::wire::{decode_fxbr, encode_fxbr, FXBR_MAGIC, FXBR_VERSION};
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::nurbs::types::{NurbsCurve, NurbsSurface};
use forgeax_modeling_kernel::ops::bevel_full::BevelError;

use super::pack_rpc_reply;
use crate::{BrepEntry, ProtocolRuntime};

// ---- Wire Constants -----------------------------------------------------------------------

const FXBR_HEADER_BYTES: usize = 64;


const SELECT_OP_FACES: u32 = 0;
const SELECT_OP_FACE: u32 = 1;
const SELECT_OP_REFERENCE: u32 = 2;

const SELECT_FLAG_LABEL: u32 = 1 << 0;
const SELECT_FLAG_LABEL_PREFIX: u32 = 1 << 1;
const SELECT_FLAG_ROLE: u32 = 1 << 2;
const SELECT_FLAG_SURFACE: u32 = 1 << 3;
const SELECT_FLAG_NORMAL: u32 = 1 << 4;
const SELECT_FLAG_NORMAL_ANGLE: u32 = 1 << 5;
const SELECT_FLAG_NEAR: u32 = 1 << 6;

const BUILD_OP_BOX: u32 = 0;
const BUILD_OP_CYLINDER: u32 = 1;
const BUILD_OP_CONE: u32 = 2;
const BUILD_OP_SPHERE: u32 = 3;
const BUILD_OP_TORUS: u32 = 4;
const BUILD_OP_EXTRUDE: u32 = 5;
const BUILD_OP_REVOLVE: u32 = 6;

const BUILD_FLAG_TOL: u32 = 1 << 0;
const BUILD_FLAG_MAX_TOL: u32 = 1 << 1;
const BUILD_FLAG_FRAME: u32 = 1 << 2;
const BUILD_FLAG_LABEL: u32 = 1 << 3;
const BUILD_FLAG_ROLE: u32 = 1 << 4;

const CONT_FLAG_GAP_TOL: u32 = 1 << 0;
const CONT_FLAG_ANGLE_TOL: u32 = 1 << 1;
const CONT_FLAG_CURVATURE_TOL: u32 = 1 << 2;
const CONT_FLAG_SAMPLES: u32 = 1 << 3;

const CONSTRAINT_OP_DERIVE: u32 = 0;




// ---- Arena-Managed BrepShape on ProtocolRuntime -------------------------------------------

/// Insert a [`BrepShape`] into `rt.brep_shapes` and return its non-zero `u64` handle.
pub(crate) fn insert_brep_shape(rt: &mut ProtocolRuntime, shape: BrepShape) -> u64 {
    rt.brep_shapes
        .insert(BrepEntry {
            shape,
            pieces: None,
        })
        .0
}

/// Borrow a single retained [`BrepShape`] and the deterministic operation counter accumulator.
pub(crate) fn with_brep_shape<R>(
    rt: &mut ProtocolRuntime,
    handle: u64,
    f: impl FnOnce(&BrepShape, &mut OpCounts) -> R,
) -> Option<R> {
    let entry = rt.brep_shapes.get(Handle(handle))?;
    Some(f(&entry.shape, &mut rt.brep_ops_accum))
}

/// Borrow a retained [`BrepEntry`] mutably along with `rt.brep_ops_accum`.
#[allow(dead_code)]
pub(crate) fn with_brep_entry_mut<R>(
    rt: &mut ProtocolRuntime,
    handle: u64,
    f: impl FnOnce(&mut BrepEntry, &mut OpCounts) -> R,
) -> Option<R> {
    let entry = rt.brep_shapes.get_mut(Handle(handle))?;
    Some(f(entry, &mut rt.brep_ops_accum))
}

/// Borrow two retained [`BrepEntry`]s immutably (supports `a == b`) along with `rt.brep_ops_accum`.
#[allow(dead_code)]
pub(crate) fn with_brep_entries2<R>(
    rt: &mut ProtocolRuntime,
    a: u64,
    b: u64,
    f: impl FnOnce(&BrepEntry, &BrepEntry, &mut OpCounts) -> R,
) -> Option<R> {
    let ea = rt.brep_shapes.get(Handle(a))?;
    let eb = rt.brep_shapes.get(Handle(b))?;
    Some(f(ea, eb, &mut rt.brep_ops_accum))
}

/// Borrow two retained [`BrepShape`]s by generational handles (supports `a == b`).
#[allow(dead_code)]
pub(crate) fn with_brep_shapes2<R>(
    rt: &mut ProtocolRuntime,
    a: u64,
    b: u64,
    f: impl FnOnce(&BrepShape, &BrepShape, &mut OpCounts) -> R,
) -> Option<R> {
    let ea = rt.brep_shapes.get(Handle(a))?;
    let eb = rt.brep_shapes.get(Handle(b))?;
    Some(f(&ea.shape, &eb.shape, &mut rt.brep_ops_accum))
}

/// Execute `f` inside `brep::ops::count_ops`, accumulating exact Rust operation counts into `accum`.
pub(crate) fn run_counted<R>(accum: &mut OpCounts, f: impl FnOnce() -> R) -> R {
    let (value, counts) = count_ops(f);
    accum.accumulate(&counts);
    value
}

// ---- Error & Binary Codec Helpers ---------------------------------------------------------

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

pub(crate) fn serialize_bevel_err(be: &BevelError) -> Vec<u8> {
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

pub(crate) fn encode_handle_fxbr(rt: &mut ProtocolRuntime, shape: BrepShape) -> Vec<u8> {
    let fxbr = encode_fxbr(&shape);
    let handle = insert_brep_shape(rt, shape);
    let mut w = BinWriter::with_capacity(16 + fxbr.len());
    w.push_u64(handle);
    w.push_u32(fxbr.len() as u32);
    w.push_u32(0);
    w.push_bytes(&fxbr);
    w.finish()
}

pub(crate) fn encode_edit_envelope(
    rt: &mut ProtocolRuntime,
    shape: BrepShape,
    prov_json: String,
) -> Vec<u8> {
    let fxbr = encode_fxbr(&shape);
    let handle = insert_brep_shape(rt, shape);
    let prov = prov_json.into_bytes();
    let mut w = BinWriter::with_capacity(16 + fxbr.len() + prov.len());
    w.push_u64(handle);
    w.push_u32(fxbr.len() as u32);
    w.push_u32(prov.len() as u32);
    w.push_bytes(&fxbr);
    w.push_bytes(&prov);
    w.finish()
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

    fn bool_byte(&mut self) -> Option<bool> {
        match self.u8()? {
            0 => Some(false),
            1 => Some(true),
            _ => None,
        }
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

    fn push_u32(&mut self, v: u32) {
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

// ---- FXBR Entity Record Readers (Shared by Unchecked Import & ReplaceFace) ----------------

fn read_nurbs_curve_record(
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
            Some(Curve::Nurbs(read_nurbs_curve_record(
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

fn read_pcurve_payload(
    r: &mut BinReader<'_>,
    ptag: u8,
    pflags: u8,
    dir_byte: i8,
) -> Option<PCurve> {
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
            Some(PCurve::Nurbs(read_nurbs_curve_record(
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

/// Decode FXBR v1 bytes into a [`BrepShape`] WITHOUT running `structure_error`, so validation,
/// structure checks, and healing can inspect structurally damaged shapes passed from TypeScript.
fn decode_fxbr_unchecked(bytes: &[u8]) -> Result<BrepShape, KernelError> {
    let mut r = BinReader::new(bytes);
    if bytes.len() < FXBR_HEADER_BYTES {
        return Err(malformed("fxbr"));
    }
    let magic = r.u32().ok_or_else(|| malformed("fxbr"))?;
    let version = r.u16().ok_or_else(|| malformed("fxbr"))?;
    let flags = r.u16().ok_or_else(|| malformed("fxbr"))?;
    if magic != FXBR_MAGIC || version != FXBR_VERSION || flags != 0 {
        return Err(malformed("fxbr"));
    }
    let tol = r.f64().ok_or_else(|| malformed("fxbr"))?;
    let max_tol = r.f64().ok_or_else(|| malformed("fxbr"))?;
    let vertex_count = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
    let curve_count = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
    let surface_count = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
    let edge_count = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
    let coedge_count = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
    let loop_count = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
    let face_count = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
    let shell_count = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
    let string_count = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
    let reserved = r.u32().ok_or_else(|| malformed("fxbr"))?;
    if reserved != 0 {
        return Err(malformed("fxbr"));
    }

    let mut strings = Vec::with_capacity(string_count.min(r.remaining() / 4));
    for _ in 0..string_count {
        let len = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
        strings.push(r.utf8(len).ok_or_else(|| malformed("fxbr"))?);
    }
    r.align8().ok_or_else(|| malformed("fxbr"))?;

    let v_bytes = vertex_count
        .checked_mul(32)
        .ok_or_else(|| malformed("fxbr"))?;
    if r.remaining() < v_bytes {
        return Err(malformed("fxbr"));
    }
    let mut vertices = Vec::with_capacity(vertex_count);
    for _ in 0..vertex_count {
        vertices.push(Vertex {
            p: r.p3().ok_or_else(|| malformed("fxbr"))?,
            tol: r.f64().ok_or_else(|| malformed("fxbr"))?,
        });
    }

    let mut curves = Vec::with_capacity(curve_count.min(r.remaining() / 8));
    for _ in 0..curve_count {
        curves.push(read_curve_record(&mut r).ok_or_else(|| malformed("fxbr"))?);
    }

    let mut surfaces = Vec::with_capacity(surface_count.min(r.remaining() / 8));
    for _ in 0..surface_count {
        surfaces.push(read_surface_record(&mut r).ok_or_else(|| malformed("fxbr"))?);
    }

    let e_bytes = edge_count
        .checked_mul(40)
        .ok_or_else(|| malformed("fxbr"))?;
    if r.remaining() < e_bytes {
        return Err(malformed("fxbr"));
    }
    let mut edges = Vec::with_capacity(edge_count);
    for _ in 0..edge_count {
        let curve = r.i32().ok_or_else(|| malformed("fxbr"))?;
        let v0 = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
        let v1 = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
        let pad = r.u32().ok_or_else(|| malformed("fxbr"))?;
        if pad != 0 {
            return Err(malformed("fxbr"));
        }
        edges.push(Edge {
            curve,
            t0: r.f64().ok_or_else(|| malformed("fxbr"))?,
            t1: r.f64().ok_or_else(|| malformed("fxbr"))?,
            v0,
            v1,
            tol: r.f64().ok_or_else(|| malformed("fxbr"))?,
        });
    }

    let mut coedges = Vec::with_capacity(coedge_count.min(r.remaining() / 8));
    for _ in 0..coedge_count {
        let edge = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
        let reversed = r.bool_byte().ok_or_else(|| malformed("fxbr"))?;
        let ptag = r.u8().ok_or_else(|| malformed("fxbr"))?;
        let pflags = r.u8().ok_or_else(|| malformed("fxbr"))?;
        let dir_byte = r.u8().ok_or_else(|| malformed("fxbr"))? as i8;
        let pcurve =
            read_pcurve_payload(&mut r, ptag, pflags, dir_byte).ok_or_else(|| malformed("fxbr"))?;
        coedges.push(Coedge {
            edge,
            reversed,
            pcurve,
        });
    }

    let mut loops = Vec::with_capacity(loop_count.min(r.remaining() / 8));
    for _ in 0..loop_count {
        let outer = r.bool_byte().ok_or_else(|| malformed("fxbr"))?;
        let pad = r.take(3).ok_or_else(|| malformed("fxbr"))?;
        if pad != [0, 0, 0] {
            return Err(malformed("fxbr"));
        }
        let n = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
        if r.remaining() < n.checked_mul(4).ok_or_else(|| malformed("fxbr"))? {
            return Err(malformed("fxbr"));
        }
        let mut lco = Vec::with_capacity(n);
        for _ in 0..n {
            lco.push(r.u32().ok_or_else(|| malformed("fxbr"))? as usize);
        }
        loops.push(Loop {
            coedges: lco,
            outer,
        });
    }

    let mut faces = Vec::with_capacity(face_count.min(r.remaining() / 20));
    for _ in 0..face_count {
        let surface = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
        let reversed = r.bool_byte().ok_or_else(|| malformed("fxbr"))?;
        let pad = r.take(3).ok_or_else(|| malformed("fxbr"))?;
        if pad != [0, 0, 0] {
            return Err(malformed("fxbr"));
        }
        let label_id = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
        let role_id = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
        let label = strings
            .get(label_id)
            .ok_or_else(|| malformed("fxbr"))?
            .clone();
        let role = strings
            .get(role_id)
            .ok_or_else(|| malformed("fxbr"))?
            .clone();
        let n = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
        if r.remaining() < n.checked_mul(4).ok_or_else(|| malformed("fxbr"))? {
            return Err(malformed("fxbr"));
        }
        let mut floops = Vec::with_capacity(n);
        for _ in 0..n {
            floops.push(r.u32().ok_or_else(|| malformed("fxbr"))? as usize);
        }
        faces.push(Face {
            surface,
            loops: floops,
            reversed,
            label,
            role,
        });
    }

    let mut shells = Vec::with_capacity(shell_count.min(r.remaining() / 4));
    for _ in 0..shell_count {
        let n = r.u32().ok_or_else(|| malformed("fxbr"))? as usize;
        if r.remaining() < n.checked_mul(4).ok_or_else(|| malformed("fxbr"))? {
            return Err(malformed("fxbr"));
        }
        let mut sfaces = Vec::with_capacity(n);
        for _ in 0..n {
            sfaces.push(r.u32().ok_or_else(|| malformed("fxbr"))? as usize);
        }
        shells.push(Shell { faces: sfaces });
    }

    r.align8().ok_or_else(|| malformed("fxbr"))?;
    if r.remaining() != 0 {
        return Err(malformed("fxbr"));
    }

    Ok(BrepShape {
        tol,
        max_tol,
        vertices,
        curves,
        surfaces,
        edges,
        coedges,
        loops,
        faces,
        shells,
    })
}

// ---- Core Dispatch Runners ----------------------------------------------------------------

fn decode_surface_kind(id: u32) -> Result<SurfaceKind, KernelError> {
    match id {
        0 => Ok(SurfaceKind::Plane),
        1 => Ok(SurfaceKind::Cylinder),
        2 => Ok(SurfaceKind::Sphere),
        3 => Ok(SurfaceKind::Cone),
        4 => Ok(SurfaceKind::Torus),
        5 => Ok(SurfaceKind::Nurbs),
        _ => Err(KernelError::invalid_value(
            "surface",
            "unknown surface kind",
        )),
    }
}

fn decode_build_options(r: &mut BinReader<'_>) -> Result<BuildOptions, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed("build"))?;
    let label_len = r.u32().ok_or_else(|| malformed("build"))? as usize;
    let role_len = r.u32().ok_or_else(|| malformed("build"))? as usize;
    let _pad = r.u32().ok_or_else(|| malformed("build"))?;
    let tol = r.f64().ok_or_else(|| malformed("build"))?;
    let max_tol = r.f64().ok_or_else(|| malformed("build"))?;
    let frame = if (flags & BUILD_FLAG_FRAME) != 0 {
        Some(r.frame().ok_or_else(|| malformed("build"))?)
    } else {
        None
    };
    let label_raw = r.utf8(label_len).ok_or_else(|| malformed("build"))?;
    let role_raw = r.utf8(role_len).ok_or_else(|| malformed("build"))?;
    r.align8().ok_or_else(|| malformed("build"))?;
    Ok(BuildOptions {
        tol: ((flags & BUILD_FLAG_TOL) != 0).then_some(tol),
        max_tol: ((flags & BUILD_FLAG_MAX_TOL) != 0).then_some(max_tol),
        frame,
        label: ((flags & BUILD_FLAG_LABEL) != 0).then_some(label_raw),
        role: ((flags & BUILD_FLAG_ROLE) != 0).then_some(role_raw),
    })
}

fn run_select(
    shape: &BrepShape,
    accum: &mut OpCounts,
    raw: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let op_id = r.u32().ok_or_else(|| malformed("select"))?;
    let arg0 = r.u32().ok_or_else(|| malformed("select"))?;
    if op_id == SELECT_OP_REFERENCE {
        return match run_counted(accum, || face_reference(shape, arg0 as usize)) {
            Ok(fr) => {
                let mut w = BinWriter::with_capacity(48);
                w.push_p3(fr.point);
                w.push_p3(fr.normal);
                Ok((0, w.finish()))
            }
            Err(be) => Ok((1, serialize_bevel_err(&be))),
        };
    }
    if op_id != SELECT_OP_FACES && op_id != SELECT_OP_FACE {
        return Err(KernelError::invalid_value(
            "op_id",
            "unknown B-Rep select op",
        ));
    }
    let flags = arg0;
    let surface_kind = r.u32().ok_or_else(|| malformed("select"))?;
    let label_len = r.u32().ok_or_else(|| malformed("select"))? as usize;
    let prefix_len = r.u32().ok_or_else(|| malformed("select"))? as usize;
    let role_len = r.u32().ok_or_else(|| malformed("select"))? as usize;
    let normal_dir = r.p3().ok_or_else(|| malformed("select"))?;
    let normal_angle = r.f64().ok_or_else(|| malformed("select"))?;
    let near_point = r.p3().ok_or_else(|| malformed("select"))?;
    let near_radius = r.f64().ok_or_else(|| malformed("select"))?;
    let label_s = r.utf8(label_len).ok_or_else(|| malformed("select"))?;
    let prefix_s = r.utf8(prefix_len).ok_or_else(|| malformed("select"))?;
    let role_s = r.utf8(role_len).ok_or_else(|| malformed("select"))?;

    let surface = if (flags & SELECT_FLAG_SURFACE) != 0 {
        Some(decode_surface_kind(surface_kind)?)
    } else {
        None
    };
    let query = FaceQuery {
        label: ((flags & SELECT_FLAG_LABEL) != 0).then_some(label_s),
        label_prefix: ((flags & SELECT_FLAG_LABEL_PREFIX) != 0).then_some(prefix_s),
        role: ((flags & SELECT_FLAG_ROLE) != 0).then_some(role_s),
        surface,
        normal: ((flags & SELECT_FLAG_NORMAL) != 0).then_some(NormalQuery {
            dir: normal_dir,
            angle: ((flags & SELECT_FLAG_NORMAL_ANGLE) != 0).then_some(normal_angle),
        }),
        near: ((flags & SELECT_FLAG_NEAR) != 0).then_some(NearQuery {
            point: near_point,
            radius: near_radius,
        }),
    };

    if op_id == SELECT_OP_FACES {
        match run_counted(accum, || select_faces(shape, &query)) {
            Ok(indices) => {
                let mut w = BinWriter::with_capacity(indices.len() * 4);
                for i in indices {
                    w.push_u32(i as u32);
                }
                Ok((0, w.finish()))
            }
            Err(be) => Ok((1, serialize_bevel_err(&be))),
        }
    } else {
        match run_counted(accum, || select_face(shape, &query)) {
            Ok(idx) => {
                let mut w = BinWriter::with_capacity(4);
                w.push_u32(idx as u32);
                Ok((0, w.finish()))
            }
            Err(be) => Ok((1, serialize_bevel_err(&be))),
        }
    }
}

fn run_transform(
    rt: &mut ProtocolRuntime,
    handle: u64,
    raw: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let placement = Placement {
        rot: [
            r.p3().ok_or_else(|| malformed("transform"))?,
            r.p3().ok_or_else(|| malformed("transform"))?,
            r.p3().ok_or_else(|| malformed("transform"))?,
        ],
        t: r.p3().ok_or_else(|| malformed("transform"))?,
    };
    let result = with_brep_shape(rt, handle, |shape, accum| {
        run_counted(accum, || transform_shape(shape, &placement))
    })
    .ok_or_else(KernelError::invalid_handle)?;
    match result {
        Ok(moved) => Ok((0, encode_handle_fxbr(rt, moved))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_build(
    rt: &mut ProtocolRuntime,
    op_id: u32,
    raw: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let common = decode_build_options(&mut r)?;
    let built: Result<BrepShape, BevelError> = match op_id {
        BUILD_OP_BOX => {
            let size = r.p3().ok_or_else(|| malformed("box"))?;
            run_counted(&mut rt.brep_ops_accum, || {
                build_box(&BoxOptions {
                    size,
                    tol: common.tol,
                    max_tol: common.max_tol,
                    frame: common.frame,
                    label: common.label,
                    role: common.role,
                })
            })
        }
        BUILD_OP_CYLINDER => {
            let radius = r.f64().ok_or_else(|| malformed("cylinder"))?;
            let height = r.f64().ok_or_else(|| malformed("cylinder"))?;
            run_counted(&mut rt.brep_ops_accum, || {
                build_cylinder(&CylinderOptions {
                    radius,
                    height,
                    tol: common.tol,
                    max_tol: common.max_tol,
                    frame: common.frame,
                    label: common.label,
                    role: common.role,
                })
            })
        }
        BUILD_OP_CONE => {
            let radius = r.f64().ok_or_else(|| malformed("cone"))?;
            let height = r.f64().ok_or_else(|| malformed("cone"))?;
            run_counted(&mut rt.brep_ops_accum, || {
                build_cone(&ConeOptions {
                    radius,
                    height,
                    tol: common.tol,
                    max_tol: common.max_tol,
                    frame: common.frame,
                    label: common.label,
                    role: common.role,
                })
            })
        }
        BUILD_OP_SPHERE => {
            let radius = r.f64().ok_or_else(|| malformed("sphere"))?;
            run_counted(&mut rt.brep_ops_accum, || {
                build_sphere(&SphereOptions {
                    radius,
                    tol: common.tol,
                    max_tol: common.max_tol,
                    frame: common.frame,
                    label: common.label,
                    role: common.role,
                })
            })
        }
        BUILD_OP_TORUS => {
            let major = r.f64().ok_or_else(|| malformed("torus"))?;
            let minor = r.f64().ok_or_else(|| malformed("torus"))?;
            run_counted(&mut rt.brep_ops_accum, || {
                build_torus(&TorusOptions {
                    major,
                    minor,
                    tol: common.tol,
                    max_tol: common.max_tol,
                    frame: common.frame,
                    label: common.label,
                    role: common.role,
                })
            })
        }
        BUILD_OP_EXTRUDE => {
            let depth = r.f64().ok_or_else(|| malformed("extrude"))?;
            let profile_len = r.u32().ok_or_else(|| malformed("extrude"))? as usize;
            let hole_count = r.u32().ok_or_else(|| malformed("extrude"))? as usize;
            let profile = r.p2_vec(profile_len).ok_or_else(|| malformed("extrude"))?;
            let mut holes = Vec::with_capacity(hole_count.min(r.remaining() / 8));
            for _ in 0..hole_count {
                let h_len = r.u32().ok_or_else(|| malformed("extrude"))? as usize;
                let _pad = r.u32().ok_or_else(|| malformed("extrude"))?;
                holes.push(r.p2_vec(h_len).ok_or_else(|| malformed("extrude"))?);
            }
            run_counted(&mut rt.brep_ops_accum, || {
                build_extrude(&ExtrudeOptions {
                    profile,
                    holes,
                    depth,
                    tol: common.tol,
                    max_tol: common.max_tol,
                    frame: common.frame,
                    label: common.label,
                    role: common.role,
                })
            })
        }
        BUILD_OP_REVOLVE => {
            let profile_len = r.u32().ok_or_else(|| malformed("revolve"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("revolve"))?;
            let profile = r.p2_vec(profile_len).ok_or_else(|| malformed("revolve"))?;
            run_counted(&mut rt.brep_ops_accum, || {
                build_revolve(&RevolveOptions {
                    profile,
                    tol: common.tol,
                    max_tol: common.max_tol,
                    frame: common.frame,
                    label: common.label,
                    role: common.role,
                })
            })
        }
        _ => {
            return Err(KernelError::invalid_value(
                "op_id",
                "unknown B-Rep build op",
            ))
        }
    };
    match built {
        Ok(shape) => Ok((0, encode_handle_fxbr(rt, shape))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_import_fxbr(rt: &mut ProtocolRuntime, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    match run_counted(&mut rt.brep_ops_accum, || decode_fxbr(raw)) {
        Ok(shape) => {
            let handle = insert_brep_shape(rt, shape);
            Ok((0, handle.to_le_bytes().to_vec()))
        }
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_import_fxbr_unchecked(
    rt: &mut ProtocolRuntime,
    raw: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let shape = decode_fxbr_unchecked(raw)?;
    let handle = insert_brep_shape(rt, shape);
    Ok((0, handle.to_le_bytes().to_vec()))
}

fn run_feature_constraints(
    shape: &BrepShape,
    accum: &mut OpCounts,
    raw: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let (op_id, options) = if raw.is_empty() {
        (CONSTRAINT_OP_DERIVE, ContinuityOptions::default())
    } else {
        let mut r = BinReader::new(raw);
        let op_id = r.u32().ok_or_else(|| malformed("constraints"))?;
        let flags = r.u32().ok_or_else(|| malformed("constraints"))?;
        let samples = r.u32().ok_or_else(|| malformed("constraints"))? as usize;
        let _pad = r.u32().ok_or_else(|| malformed("constraints"))?;
        let gap_tol = r.f64().ok_or_else(|| malformed("constraints"))?;
        let angle_tol = r.f64().ok_or_else(|| malformed("constraints"))?;
        let curvature_tol = r.f64().ok_or_else(|| malformed("constraints"))?;
        (
            op_id,
            ContinuityOptions {
                gap_tol: ((flags & CONT_FLAG_GAP_TOL) != 0).then_some(gap_tol),
                angle_tol: ((flags & CONT_FLAG_ANGLE_TOL) != 0).then_some(angle_tol),
                curvature_tol: ((flags & CONT_FLAG_CURVATURE_TOL) != 0).then_some(curvature_tol),
                samples: ((flags & CONT_FLAG_SAMPLES) != 0).then_some(samples),
            },
        )
    };
    match op_id {
        CONSTRAINT_OP_DERIVE => {
            match run_counted(accum, || {
                derive_feature_constraints_with_options(shape, options)
            }) {
                Ok(set) => Ok((0, set.to_json().into_bytes())),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        _ => Err(KernelError::invalid_value(
            "op_id",
            "unknown feature constraint op",
        )),
    }
}

pub(crate) fn read_u64_prefix<'a>(
    payload: &'a [u8],
    field: &'static str,
) -> Result<(u64, &'a [u8]), KernelError> {
    if payload.len() < 8 {
        return Err(malformed(field));
    }
    let handle = u64::from_le_bytes([
        payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
        payload[7],
    ]);
    Ok((handle, &payload[8..]))
}

pub(crate) fn read_u32_prefix<'a>(
    payload: &'a [u8],
    field: &'static str,
) -> Result<(u32, &'a [u8]), KernelError> {
    if payload.len() < 4 {
        return Err(malformed(field));
    }
    let v = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]);
    Ok((v, &payload[4..]))
}

// ---- Protocol RPC Dispatcher --------------------------------------------------------------

#[inline(never)]
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    sub: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match sub {
        "import_fxbr" => {
            let (st, blob) = run_import_fxbr(rt, payload)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "import_fxbr_unchecked" => {
            let (st, blob) = run_import_fxbr_unchecked(rt, payload)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "export_fxbr" => {
            let (handle, _) = read_u64_prefix(payload, "handle")?;
            with_brep_shape(rt, handle, |shape, _| encode_fxbr(shape))
                .ok_or_else(KernelError::invalid_handle)
        }
        "free" => {
            let (handle, _) = read_u64_prefix(payload, "handle")?;
            Ok(vec![u8::from(
                rt.brep_shapes.remove(Handle(handle)).is_some(),
            )])
        }
        "live_count" => Ok((rt.brep_shapes.live_count() as u32).to_le_bytes().to_vec()),
        "ops_snapshot" => {
            let reset = payload.first().copied().unwrap_or(0);
            let counts = rt.brep_ops_accum;
            if reset != 0 {
                rt.brep_ops_accum = OpCounts::default();
            }
            let mut w = BinWriter::with_capacity(80);
            w.push_f64(counts.segment_pairs as f64);
            w.push_f64(counts.segment_gaps as f64);
            w.push_f64(counts.surface_evals as f64);
            w.push_f64(counts.curve_evals as f64);
            w.push_f64(counts.quadrature_evals as f64);
            w.push_f64(counts.triangulations as f64);
            w.push_f64(counts.triangulation_points as f64);
            w.push_f64(counts.vertex_calls as f64);
            w.push_f64(counts.vertex_probes as f64);
            w.push_f64(counts.finite_checks as f64);
            Ok(w.finish())
        }
        "structure_error" => {
            let (handle, _) = read_u64_prefix(payload, "handle")?;
            let (st, blob) = with_brep_shape(rt, handle, |shape, accum| {
                match run_counted(accum, || structure_error(shape)) {
                    None => (0, Vec::new()),
                    Some(be) => (1, serialize_bevel_err(&be)),
                }
            })
            .ok_or_else(KernelError::invalid_handle)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "validate" => {
            let (handle, rest) = read_u64_prefix(payload, "handle")?;
            let mut r = BinReader::new(rest);
            let has_density = r.u8().ok_or_else(|| malformed("validate"))?;
            let density = r.f64().ok_or_else(|| malformed("validate"))?;
            let options = ValidationOptions {
                density: (has_density != 0).then_some(density),
            };
            with_brep_shape(rt, handle, |shape, accum| {
                let report = run_counted(accum, || validate_with_options(shape, options));
                report.to_json().into_bytes()
            })
            .ok_or_else(KernelError::invalid_handle)
        }
        "select" => {
            let (handle, raw) = read_u64_prefix(payload, "handle")?;
            let (st, blob) =
                with_brep_shape(rt, handle, |shape, accum| run_select(shape, accum, raw))
                    .ok_or_else(KernelError::invalid_handle)??;
            Ok(pack_rpc_reply(st, blob))
        }
        "transform" => {
            let (handle, raw) = read_u64_prefix(payload, "handle")?;
            let (st, blob) = run_transform(rt, handle, raw)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "build" => {
            let (op_id, raw) = read_u32_prefix(payload, "op_id")?;
            let (st, blob) = run_build(rt, op_id, raw)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "feature_constraints" => {
            let (handle, raw) = read_u64_prefix(payload, "handle")?;
            let (st, blob) = with_brep_shape(rt, handle, |shape, accum| {
                run_feature_constraints(shape, accum, raw)
            })
            .ok_or_else(KernelError::invalid_handle)??;
            Ok(pack_rpc_reply(st, blob))
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown rpc.brep method '{sub}'"),
        )),
    }
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn read_u64_le(b: &[u8]) -> u64 {
        u64::from_le_bytes(b[0..8].try_into().unwrap())
    }

    fn unpack(res: Vec<u8>) -> (u8, Vec<u8>) {
        (res[0], res[1..].to_vec())
    }

    fn make_box_payload(size: P3, label: Option<&str>) -> Vec<u8> {
        let mut w = BinWriter::with_capacity(96);
        let flags = if label.is_some() { BUILD_FLAG_LABEL } else { 0 };
        let label_bytes = label.unwrap_or("").as_bytes();
        w.push_u32(flags);
        w.push_u32(label_bytes.len() as u32);
        w.push_u32(0);
        w.push_u32(0);
        w.push_f64(0.0);
        w.push_f64(0.0);
        w.push_bytes(label_bytes);
        w.pad8();
        w.push_p3(size);
        w.finish()
    }

    #[test]
    fn arena_lifecycle_and_fxbr_roundtrip() {
        let mut rt = ProtocolRuntime::new();
        let before = u32::from_le_bytes(
            dispatch(&mut rt, "live_count", &[])
                .unwrap()
                .try_into()
                .unwrap(),
        );
        let payload = make_box_payload([2.0, 3.0, 4.0], Some("plate"));
        let (st, blob) = run_build(&mut rt, BUILD_OP_BOX, &payload).unwrap();
        assert_eq!(st, 0);
        let h1 = read_u64_le(&blob);
        assert_ne!(h1, 0);
        assert_eq!(rt.brep_shapes.live_count() as u32, before + 1);

        let fxbr = dispatch(&mut rt, "export_fxbr", &h1.to_le_bytes()).unwrap();
        let (st2, blob2) = run_import_fxbr(&mut rt, &fxbr).unwrap();
        assert_eq!(st2, 0);
        let h2 = read_u64_le(&blob2);
        assert_ne!(h2, h1);
        assert!(with_brep_shapes2(&mut rt, h1, h2, |a, b, _| a == b).unwrap());

        assert_eq!(dispatch(&mut rt, "free", &h1.to_le_bytes()).unwrap(), vec![1]);
        assert_eq!(dispatch(&mut rt, "free", &h1.to_le_bytes()).unwrap(), vec![0]);
        assert_eq!(dispatch(&mut rt, "free", &h2.to_le_bytes()).unwrap(), vec![1]);
        assert_eq!(rt.brep_shapes.live_count() as u32, before);
        assert!(dispatch(&mut rt, "export_fxbr", &h1.to_le_bytes()).is_err());
    }

    #[test]
    fn validate_select_transform_and_feature_constraints() {
        let mut rt = ProtocolRuntime::new();
        let _ = dispatch(&mut rt, "ops_snapshot", &[1]).unwrap();
        let payload = make_box_payload([2.0, 3.0, 4.0], Some("case"));
        let (st, blob) = run_build(&mut rt, BUILD_OP_BOX, &payload).unwrap();
        assert_eq!(st, 0);
        let h = read_u64_le(&blob);

        let mut vp = Vec::with_capacity(17);
        vp.extend_from_slice(&h.to_le_bytes());
        vp.push(1);
        vp.extend_from_slice(&2.0f64.to_le_bytes());
        let vjson = String::from_utf8(dispatch(&mut rt, "validate", &vp).unwrap()).unwrap();
        assert!(vjson.contains("\"ok\":true"));
        assert!(vjson.contains("\"volume\":24"));

        let (fcst, fcblob) = with_brep_shape(&mut rt, h, |s, a| run_feature_constraints(s, a, &[]))
            .unwrap()
            .unwrap();
        assert_eq!(fcst, 0);
        assert!(String::from_utf8(fcblob).unwrap().contains("\"align-tangent\""));

        // Retired engineering RPCs must report CapabilityUnavailable.
        assert!(dispatch(&mut rt, "edit", &[]).is_err());
        assert!(dispatch(&mut rt, "heal", &[]).is_err());
        assert!(dispatch(&mut rt, "measure", &[]).is_err());
        assert!(dispatch(&mut rt, "continuity", &[]).is_err());

        let (sst, _) = unpack(dispatch(&mut rt, "structure_error", &h.to_le_bytes()).unwrap());
        assert_eq!(sst, 0);
        assert_eq!(dispatch(&mut rt, "free", &h.to_le_bytes()).unwrap(), vec![1]);
    }
}
