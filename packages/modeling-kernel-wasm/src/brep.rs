//! Zero-copy C-ABI WASM exports for the exact B-Rep solid/surface kernel:
//! generational `BrepArena`, FXBR v1 and canonical JSON (`forgeax-brep` v1) wire codecs,
//! deterministic operation counters, structural & geometric validation, closed-form measurement,
//! declarative face selection, rigid transforms, analytic primitive builders, cross-edge
//! continuity, feature constraints, NURBS diagnostic patch extraction, direct topological edits,
//! bounded-tolerance healing, and edge/polygon/chord splits.
//!
//! Status convention for `-> i32` exports (matching `nurbs.rs`):
//! - `0`: succeeded (`rt.last_blob` holds the output payload)
//! - `1`: domain/validation error (`rt.last_blob` holds structured `BevelError` JSON)
//! - `< 0`: kernel/FFI error (`rt.last_error_*` holds `KernelError`)

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fmt::Write as _;

use forgeax_modeling_kernel::arena::{Arena, Handle};
use forgeax_modeling_kernel::brep::build::{
    build_box, build_cone, build_cylinder, build_extrude, build_revolve, build_sphere, build_torus,
    BoxOptions, BuildOptions, ConeOptions, CylinderOptions, ExtrudeOptions, RevolveOptions,
    SphereOptions, TorusOptions,
};
use forgeax_modeling_kernel::brep::continuity::{measure_continuity, ContinuityOptions};
use forgeax_modeling_kernel::brep::diagnostics::{
    shape_surfaces_with_options, ShapeSurfaces, ShapeSurfacesOptions,
};
use forgeax_modeling_kernel::brep::edit::{
    delete_faces, hole_loops, merge_edges, merge_faces, remove_hole, replace_face, simplify,
    split_edge, split_face, ReplaceFaceOptions, SplitAxis, SplitFaceOptions,
};
use forgeax_modeling_kernel::brep::feature_constraints::{
    derive_feature_constraints_with_options, inspect_constraints,
};
use forgeax_modeling_kernel::brep::heal::{find_defects, heal, HealOptions};
use forgeax_modeling_kernel::brep::measure::{
    measure, measure_trimmed_face, measure_trimmed_volume, measure_volume,
};
use forgeax_modeling_kernel::brep::ops::{count_ops, OpCounts};
use forgeax_modeling_kernel::brep::select::{
    face_reference, select_face, select_faces, FaceQuery, NearQuery, NormalQuery,
};
use forgeax_modeling_kernel::brep::split::{
    boundary_sites, split_edge_at, split_face_along_chord, split_face_at_vertices,
    split_planar_polygon, EdgeSite, SectionLine,
};
use forgeax_modeling_kernel::brep::structure::structure_error;
use forgeax_modeling_kernel::brep::transform::{transform_shape, Placement};
use forgeax_modeling_kernel::brep::types::{
    BrepShape, Coedge, Curve, Edge, Face, Frame, Loop, PCurve, Shell, Surface, SurfaceKind, Vertex,
};
use forgeax_modeling_kernel::brep::validate::{validate_with_options, ValidationOptions};
use forgeax_modeling_kernel::brep::vec::{P2, P3};
use forgeax_modeling_kernel::brep::wire::{
    decode_fxbr, deserialize_shape_json, encode_fxbr, try_serialize_shape_json, FXBR_MAGIC,
    FXBR_VERSION,
};
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::nurbs::types::{NurbsCurve, NurbsSurface};
use forgeax_modeling_kernel::ops::bevel_full::BevelError;

use crate::{kernel_status, RT};

// ---- Wire Constants -----------------------------------------------------------------------

const FXBR_HEADER_BYTES: usize = 64;

const MEASURE_MODE_SHAPE: u32 = 0;
const MEASURE_MODE_VOLUME: u32 = 1;
const MEASURE_MODE_TRIMMED_FACE: u32 = 2;
const MEASURE_MODE_TRIMMED_VOLUME: u32 = 3;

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
const CONSTRAINT_OP_INSPECT: u32 = 1;

const EDIT_OP_DELETE_FACES: u32 = 0;
const EDIT_OP_MERGE_FACES: u32 = 1;
const EDIT_OP_MERGE_EDGES: u32 = 2;
const EDIT_OP_SPLIT_EDGE: u32 = 3;
const EDIT_OP_SPLIT_FACE: u32 = 4;
const EDIT_OP_REPLACE_FACE: u32 = 5;
const EDIT_OP_HOLE_LOOPS: u32 = 6;
const EDIT_OP_REMOVE_HOLE: u32 = 7;
const EDIT_OP_SIMPLIFY: u32 = 8;

const HEAL_OP_FIND_DEFECTS: u32 = 0;
const HEAL_OP_HEAL: u32 = 1;

const SPLIT_OP_EDGE_AT: u32 = 0;
const SPLIT_OP_PLANAR_POLYGON: u32 = 1;
const SPLIT_OP_BOUNDARY_SITES: u32 = 2;
const SPLIT_OP_FACE_ALONG_CHORD: u32 = 3;
const SPLIT_OP_FACE_AT_VERTICES: u32 = 4;

// ---- Arena-Managed BrepShape --------------------------------------------------------------

/// Extensible arena entry for a retained [`BrepShape`].
/// Phase 3B/3C modules can attach derived caches (e.g. analytic pieces) here without changing
/// the arena handle protocol.
pub(crate) struct BrepEntry {
    pub shape: BrepShape,
    pub pieces: Option<Vec<forgeax_modeling_kernel::brep::query::pieces::Piece>>,
}

struct BrepArena {
    arena: Arena<BrepEntry>,
}

impl BrepArena {
    fn new() -> Self {
        Self {
            arena: Arena::new(),
        }
    }
}

thread_local! {
    static BREP_ARENA: RefCell<BrepArena> = RefCell::new(BrepArena::new());
    static BREP_OPS_ACCUM: RefCell<OpCounts> = RefCell::new(OpCounts::default());
}

/// Insert a [`BrepShape`] into the thread-local generational arena and return its non-zero `u64` handle.
pub(crate) fn insert_brep_shape(shape: BrepShape) -> u64 {
    BREP_ARENA.with(|cell| {
        cell.borrow_mut()
            .arena
            .insert(BrepEntry {
                shape,
                pieces: None,
            })
            .0
    })
}

/// Borrow a single retained [`BrepShape`] by generational handle.
pub(crate) fn with_brep_shape<R>(handle: u64, f: impl FnOnce(&BrepShape) -> R) -> Option<R> {
    BREP_ARENA.with(|cell| {
        let guard = cell.borrow();
        let entry = guard.arena.get(Handle(handle))?;
        Some(f(&entry.shape))
    })
}

/// Borrow a retained [`BrepEntry`] mutably (e.g. to populate cached query pieces).
#[allow(dead_code)]
pub(crate) fn with_brep_entry_mut<R>(
    handle: u64,
    f: impl FnOnce(&mut BrepEntry) -> R,
) -> Option<R> {
    BREP_ARENA.with(|cell| {
        let mut guard = cell.borrow_mut();
        let entry = guard.arena.get_mut(Handle(handle))?;
        Some(f(entry))
    })
}

/// Borrow two retained [`BrepEntry`]s immutably (supports `a == b`).
#[allow(dead_code)]
pub(crate) fn with_brep_entries2<R>(
    a: u64,
    b: u64,
    f: impl FnOnce(&BrepEntry, &BrepEntry) -> R,
) -> Option<R> {
    BREP_ARENA.with(|cell| {
        let guard = cell.borrow();
        let ea = guard.arena.get(Handle(a))?;
        let eb = guard.arena.get(Handle(b))?;
        Some(f(ea, eb))
    })
}

/// Borrow two retained [`BrepShape`]s by generational handles (supports `a == b`).
#[allow(dead_code)]
pub(crate) fn with_brep_shapes2<R>(
    a: u64,
    b: u64,
    f: impl FnOnce(&BrepShape, &BrepShape) -> R,
) -> Option<R> {
    BREP_ARENA.with(|cell| {
        let guard = cell.borrow();
        let ea = guard.arena.get(Handle(a))?;
        let eb = guard.arena.get(Handle(b))?;
        Some(f(&ea.shape, &eb.shape))
    })
}

/// Execute `f` inside `brep::ops::count_ops`, accumulating exact Rust operation counts into the
/// thread-local snapshot buffer so `mk_brep_ops_snapshot` reflects every B-Rep WASM call.
pub(crate) fn run_counted<R>(f: impl FnOnce() -> R) -> R {
    let (value, counts) = count_ops(f);
    BREP_OPS_ACCUM.with(|accum| accum.borrow_mut().accumulate(&counts));
    value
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

fn finish_status(res: Result<(i32, Vec<u8>), KernelError>) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let (status, blob) = res?;
        rt.last_blob = blob;
        Ok(status)
    })
}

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

fn encode_edit_envelope(shape: BrepShape, prov_json: String) -> Vec<u8> {
    let fxbr = encode_fxbr(&shape);
    let handle = insert_brep_shape(shape);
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
        _ => Err(KernelError::invalid_value("surface", "unknown surface kind")),
    }
}

fn decode_continuity_options(r: &mut BinReader<'_>) -> Result<ContinuityOptions, KernelError> {
    let flags = r.u32().ok_or_else(|| malformed("continuity"))?;
    let samples = r.u32().ok_or_else(|| malformed("continuity"))? as usize;
    let gap_tol = r.f64().ok_or_else(|| malformed("continuity"))?;
    let angle_tol = r.f64().ok_or_else(|| malformed("continuity"))?;
    let curvature_tol = r.f64().ok_or_else(|| malformed("continuity"))?;
    Ok(ContinuityOptions {
        gap_tol: ((flags & CONT_FLAG_GAP_TOL) != 0).then_some(gap_tol),
        angle_tol: ((flags & CONT_FLAG_ANGLE_TOL) != 0).then_some(angle_tol),
        curvature_tol: ((flags & CONT_FLAG_CURVATURE_TOL) != 0).then_some(curvature_tol),
        samples: ((flags & CONT_FLAG_SAMPLES) != 0).then_some(samples),
    })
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

fn run_measure(shape: &BrepShape, mode: u32, face_index: u32) -> Result<(i32, Vec<u8>), KernelError> {
    match mode {
        MEASURE_MODE_SHAPE => match run_counted(|| measure(shape)) {
            Ok(m) => {
                let mut w =
                    BinWriter::with_capacity(56 + m.faces.len() * 16 + m.shells.len() * 16);
                w.push_f64(m.area);
                w.push_f64(m.volume);
                w.push_u32(u32::from(m.centroid.is_some()));
                w.push_u32(m.faces.len() as u32);
                w.push_u32(m.shells.len() as u32);
                w.push_u32(0);
                w.push_p3(m.centroid.unwrap_or([0.0; 3]));
                for f in &m.faces {
                    w.push_f64(f.area);
                    w.push_f64(f.volume);
                }
                for s in &m.shells {
                    w.push_f64(s.area);
                    w.push_f64(s.volume);
                }
                Ok((0, w.finish()))
            }
            Err(be) => Ok((1, serialize_bevel_err(&be))),
        },
        MEASURE_MODE_VOLUME => match run_counted(|| measure_volume(shape)) {
            Ok(v) => {
                let mut w = BinWriter::with_capacity(16 + v.shells.len() * 8);
                w.push_f64(v.volume);
                w.push_u32(v.shells.len() as u32);
                w.push_u32(0);
                for &sv in &v.shells {
                    w.push_f64(sv);
                }
                Ok((0, w.finish()))
            }
            Err(be) => Ok((1, serialize_bevel_err(&be))),
        },
        MEASURE_MODE_TRIMMED_FACE => {
            match run_counted(|| measure_trimmed_face(shape, face_index as usize)) {
                Ok(m) => {
                    let mut w = BinWriter::with_capacity(40);
                    w.push_f64(m.area);
                    w.push_f64(m.volume);
                    w.push_p3(m.moment);
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        MEASURE_MODE_TRIMMED_VOLUME => {
            match run_counted(|| measure_trimmed_volume(shape, face_index as usize)) {
                Ok(vol) => {
                    let mut w = BinWriter::with_capacity(8);
                    w.push_f64(vol);
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        _ => Err(KernelError::invalid_value(
            "mode",
            "unknown B-Rep measure mode",
        )),
    }
}

fn run_select(shape: &BrepShape, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let op_id = r.u32().ok_or_else(|| malformed("select"))?;
    let arg0 = r.u32().ok_or_else(|| malformed("select"))?;
    if op_id == SELECT_OP_REFERENCE {
        return match run_counted(|| face_reference(shape, arg0 as usize)) {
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
        match run_counted(|| select_faces(shape, &query)) {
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
        match run_counted(|| select_face(shape, &query)) {
            Ok(idx) => {
                let mut w = BinWriter::with_capacity(4);
                w.push_u32(idx as u32);
                Ok((0, w.finish()))
            }
            Err(be) => Ok((1, serialize_bevel_err(&be))),
        }
    }
}

fn run_transform(handle: u64, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let placement = Placement {
        rot: [
            r.p3().ok_or_else(|| malformed("transform"))?,
            r.p3().ok_or_else(|| malformed("transform"))?,
            r.p3().ok_or_else(|| malformed("transform"))?,
        ],
        t: r.p3().ok_or_else(|| malformed("transform"))?,
    };
    let result = with_brep_shape(handle, |shape| run_counted(|| transform_shape(shape, &placement)))
        .ok_or_else(KernelError::invalid_handle)?;
    match result {
        Ok(moved) => Ok((0, encode_handle_fxbr(moved))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_build(op_id: u32, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    let common = decode_build_options(&mut r)?;
    let built: Result<BrepShape, BevelError> = match op_id {
        BUILD_OP_BOX => {
            let size = r.p3().ok_or_else(|| malformed("box"))?;
            run_counted(|| {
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
            run_counted(|| {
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
            run_counted(|| {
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
            run_counted(|| {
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
            run_counted(|| {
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
            run_counted(|| {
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
            run_counted(|| {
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
        _ => return Err(KernelError::invalid_value("op_id", "unknown B-Rep build op")),
    };
    match built {
        Ok(shape) => Ok((0, encode_handle_fxbr(shape))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn encode_shape_surfaces(ss: &ShapeSurfaces) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(256);
    w.push_u32(ss.surfaces.len() as u32);
    w.push_u32(ss.skipped.len() as u32);
    for (idx, patch) in ss.surfaces.iter().enumerate() {
        let name_bytes = patch.name.as_bytes();
        w.push_u32(ss.faces[idx] as u32);
        w.push_u32(name_bytes.len() as u32);
        w.push_u32(patch.trims.len() as u32);
        w.push_u32(0);
        w.push_bytes(name_bytes);
        w.pad8();

        let ns = &patch.surface;
        w.push_u32(ns.degree_u as u32);
        w.push_u32(ns.degree_v as u32);
        w.push_u32(ns.nu as u32);
        w.push_u32(ns.nv as u32);
        w.push_u32(ns.knots_u.len() as u32);
        w.push_u32(ns.knots_v.len() as u32);
        w.push_u32(u32::from(ns.weights.is_some()));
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

        for trim in &patch.trims {
            w.push_u32(trim.len() as u32);
            w.push_u32(0);
            for &pt in trim {
                w.push_p2(pt);
            }
        }
    }
    for skip in &ss.skipped {
        let reason_bytes = skip.reason.as_bytes();
        w.push_u32(skip.face as u32);
        w.push_u32(reason_bytes.len() as u32);
        w.push_bytes(reason_bytes);
        w.pad8();
    }
    w.finish()
}

fn run_edit(op_id: u32, handle: u64, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    if op_id == EDIT_OP_HOLE_LOOPS {
        let face = r.u32().ok_or_else(|| malformed("edit"))? as usize;
        let loops = with_brep_shape(handle, |shape| run_counted(|| hole_loops(shape, face)))
            .ok_or_else(KernelError::invalid_handle)?;
        let mut w = BinWriter::with_capacity(loops.len() * 4);
        for l in loops {
            w.push_u32(l as u32);
        }
        return Ok((0, w.finish()));
    }
    let edited = with_brep_shape(handle, |shape| match op_id {
        EDIT_OP_DELETE_FACES => {
            let count = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            if r.remaining() < count.checked_mul(4).ok_or_else(|| malformed("edit"))? {
                return Err(malformed("edit"));
            }
            let mut faces = Vec::with_capacity(count);
            for _ in 0..count {
                faces.push(r.u32().ok_or_else(|| malformed("edit"))? as usize);
            }
            Ok(run_counted(|| delete_faces(shape, &faces)))
        }
        EDIT_OP_MERGE_FACES => {
            let a = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            let b = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            Ok(run_counted(|| merge_faces(shape, a, b)))
        }
        EDIT_OP_MERGE_EDGES => {
            let a = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            let b = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            Ok(run_counted(|| merge_edges(shape, a, b)))
        }
        EDIT_OP_SPLIT_EDGE => {
            let edge = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("edit"))?;
            let t = r.f64().ok_or_else(|| malformed("edit"))?;
            Ok(run_counted(|| split_edge(shape, edge, t)))
        }
        EDIT_OP_SPLIT_FACE => {
            let face = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            let axis_id = r.u32().ok_or_else(|| malformed("edit"))?;
            let at = r.f64().ok_or_else(|| malformed("edit"))?;
            let axis = match axis_id {
                0 => SplitAxis::U,
                1 => SplitAxis::V,
                _ => {
                    return Err(KernelError::invalid_value(
                        "axis",
                        "expected 0 (u) or 1 (v)",
                    ))
                }
            };
            Ok(run_counted(|| split_face(shape, face, SplitFaceOptions { axis, at })))
        }
        EDIT_OP_REPLACE_FACE => {
            let face = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            let n_pcurves = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            let surface = read_surface_record(&mut r).ok_or_else(|| malformed("edit"))?;
            let pcurves = if n_pcurves > 0 {
                let mut map = BTreeMap::new();
                for _ in 0..n_pcurves {
                    let coedge_idx = r.u32().ok_or_else(|| malformed("edit"))? as usize;
                    let ptag = r.u8().ok_or_else(|| malformed("edit"))?;
                    let pflags = r.u8().ok_or_else(|| malformed("edit"))?;
                    let dir = r.u8().ok_or_else(|| malformed("edit"))? as i8;
                    let _pad = r.u8().ok_or_else(|| malformed("edit"))?;
                    let pc = read_pcurve_payload(&mut r, ptag, pflags, dir)
                        .ok_or_else(|| malformed("edit"))?;
                    map.insert(coedge_idx, pc);
                }
                Some(map)
            } else {
                None
            };
            Ok(run_counted(|| {
                replace_face(shape, face, &ReplaceFaceOptions { surface, pcurves })
            }))
        }
        EDIT_OP_REMOVE_HOLE => {
            let face = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            let loop_idx = r.u32().ok_or_else(|| malformed("edit"))? as usize;
            Ok(run_counted(|| remove_hole(shape, face, loop_idx)))
        }
        EDIT_OP_SIMPLIFY => Ok(run_counted(|| simplify(shape))),
        _ => Err(KernelError::invalid_value("op_id", "unknown B-Rep edit op")),
    })
    .ok_or_else(KernelError::invalid_handle)??;
    match edited {
        Ok(res) => Ok((0, encode_edit_envelope(res.shape, res.provenance.to_json()))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_heal(op_id: u32, handle: u64, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let options = if raw.is_empty() {
        HealOptions::default()
    } else {
        let mut r = BinReader::new(raw);
        let has_tol = r.u32().ok_or_else(|| malformed("heal"))?;
        let _pad = r.u32().ok_or_else(|| malformed("heal"))?;
        let tol = r.f64().ok_or_else(|| malformed("heal"))?;
        HealOptions {
            tol: (has_tol != 0).then_some(tol),
        }
    };
    match op_id {
        HEAL_OP_FIND_DEFECTS => {
            let res = with_brep_shape(handle, |shape| run_counted(|| find_defects(shape, options)))
                .ok_or_else(KernelError::invalid_handle)?;
            match res {
                Ok(defects) => {
                    let parts: Vec<String> = defects.iter().map(|d| d.to_json()).collect();
                    Ok((0, format!("[{}]", parts.join(",")).into_bytes()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        HEAL_OP_HEAL => {
            let res = with_brep_shape(handle, |shape| run_counted(|| heal(shape, options)))
                .ok_or_else(KernelError::invalid_handle)?;
            match res {
                Ok(res) => {
                    let fxbr = encode_fxbr(&res.shape);
                    let new_handle = insert_brep_shape(res.shape);
                    let prov = res.provenance.to_json().into_bytes();
                    let report = res.report.to_json().into_bytes();
                    let mut w =
                        BinWriter::with_capacity(24 + fxbr.len() + prov.len() + report.len());
                    w.push_u64(new_handle);
                    w.push_u32(fxbr.len() as u32);
                    w.push_u32(prov.len() as u32);
                    w.push_u32(report.len() as u32);
                    w.push_u32(0);
                    w.push_bytes(&fxbr);
                    w.push_bytes(&prov);
                    w.push_bytes(&report);
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        _ => Err(KernelError::invalid_value("op_id", "unknown B-Rep heal op")),
    }
}

fn encode_chord_split(shape: BrepShape, faces: [usize; 2]) -> Vec<u8> {
    let fxbr = encode_fxbr(&shape);
    let handle = insert_brep_shape(shape);
    let mut w = BinWriter::with_capacity(24 + fxbr.len());
    w.push_u64(handle);
    w.push_u32(fxbr.len() as u32);
    w.push_u32(faces[0] as u32);
    w.push_u32(faces[1] as u32);
    w.push_u32(0);
    w.push_bytes(&fxbr);
    w.finish()
}

fn run_split(op_id: u32, handle: u64, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = BinReader::new(raw);
    match op_id {
        SPLIT_OP_PLANAR_POLYGON => {
            let n_pts = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let i = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let j = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("split"))?;
            let tol = r.f64().ok_or_else(|| malformed("split"))?;
            let poly = r.p3_vec(n_pts).ok_or_else(|| malformed("split"))?;
            match run_counted(|| split_planar_polygon(&poly, i, j, tol)) {
                Ok(sp) => {
                    let mut w =
                        BinWriter::with_capacity(8 + (sp.first.len() + sp.second.len()) * 24);
                    w.push_u32(sp.first.len() as u32);
                    w.push_u32(sp.second.len() as u32);
                    for &p in &sp.first {
                        w.push_p3(p);
                    }
                    for &p in &sp.second {
                        w.push_p3(p);
                    }
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        SPLIT_OP_EDGE_AT => {
            let edge = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("split"))?;
            let t = r.f64().ok_or_else(|| malformed("split"))?;
            let res = with_brep_shape(handle, |shape| run_counted(|| split_edge_at(shape, edge, t)))
                .ok_or_else(KernelError::invalid_handle)?;
            match res {
                Ok(res) => {
                    let fxbr = encode_fxbr(&res.shape);
                    let new_handle = insert_brep_shape(res.shape);
                    let mut w = BinWriter::with_capacity(16 + fxbr.len());
                    w.push_u64(new_handle);
                    w.push_u32(fxbr.len() as u32);
                    w.push_u32(res.vertex as u32);
                    w.push_bytes(&fxbr);
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        SPLIT_OP_BOUNDARY_SITES => {
            let face_index = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("split"))?;
            let o = r.p3().ok_or_else(|| malformed("split"))?;
            let d = r.p3().ok_or_else(|| malformed("split"))?;
            let res = with_brep_shape(handle, |shape| {
                run_counted(|| boundary_sites(shape, face_index, SectionLine { o, d }))
            })
            .ok_or_else(KernelError::invalid_handle)?;
            match res {
                Ok([a, c]) => {
                    let mut w = BinWriter::with_capacity(24);
                    w.push_u32(a.edge as u32);
                    w.push_u32(c.edge as u32);
                    w.push_f64(a.t);
                    w.push_f64(c.t);
                    Ok((0, w.finish()))
                }
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        SPLIT_OP_FACE_ALONG_CHORD => {
            let face_index = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let edge_a = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let edge_c = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("split"))?;
            let t_a = r.f64().ok_or_else(|| malformed("split"))?;
            let t_c = r.f64().ok_or_else(|| malformed("split"))?;
            let res = with_brep_shape(handle, |shape| {
                run_counted(|| {
                    split_face_along_chord(
                        shape,
                        face_index,
                        EdgeSite {
                            edge: edge_a,
                            t: t_a,
                        },
                        EdgeSite {
                            edge: edge_c,
                            t: t_c,
                        },
                    )
                })
            })
            .ok_or_else(KernelError::invalid_handle)?;
            match res {
                Ok(res) => Ok((0, encode_chord_split(res.shape, res.faces))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        SPLIT_OP_FACE_AT_VERTICES => {
            let face_index = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let va = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let vb = r.u32().ok_or_else(|| malformed("split"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("split"))?;
            let res = with_brep_shape(handle, |shape| {
                run_counted(|| split_face_at_vertices(shape, face_index, va, vb))
            })
            .ok_or_else(KernelError::invalid_handle)?;
            match res {
                Ok(res) => Ok((0, encode_chord_split(res.shape, res.faces))),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        _ => Err(KernelError::invalid_value("op_id", "unknown B-Rep split op")),
    }
}

fn run_import_fxbr(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    match run_counted(|| decode_fxbr(raw)) {
        Ok(shape) => {
            let handle = insert_brep_shape(shape);
            Ok((0, handle.to_le_bytes().to_vec()))
        }
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_import_fxbr_unchecked(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let shape = decode_fxbr_unchecked(raw)?;
    let handle = insert_brep_shape(shape);
    Ok((0, handle.to_le_bytes().to_vec()))
}

fn run_deserialize_json(raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let text =
        std::str::from_utf8(raw).map_err(|_| KernelError::invalid_value("json", "invalid UTF-8"))?;
    match run_counted(|| deserialize_shape_json(text)) {
        Ok(shape) => Ok((0, encode_handle_fxbr(shape))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_continuity(shape: &BrepShape, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let options = if raw.is_empty() {
        ContinuityOptions::default()
    } else {
        let mut r = BinReader::new(raw);
        decode_continuity_options(&mut r)?
    };
    match run_counted(|| measure_continuity(shape, options)) {
        Ok(report) => Ok((0, report.to_json().into_bytes())),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

fn run_feature_constraints(shape: &BrepShape, raw: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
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
            match run_counted(|| derive_feature_constraints_with_options(shape, options)) {
                Ok(set) => Ok((0, set.to_json().into_bytes())),
                Err(be) => Ok((1, serialize_bevel_err(&be))),
            }
        }
        CONSTRAINT_OP_INSPECT => match run_counted(|| inspect_constraints(shape)) {
            Ok(insp) => Ok((0, insp.to_json().into_bytes())),
            Err(be) => Ok((1, serialize_bevel_err(&be))),
        },
        _ => Err(KernelError::invalid_value(
            "op_id",
            "unknown feature constraint op",
        )),
    }
}

// ---- Scalar C-ABI Exports -----------------------------------------------------------------

/// Import a structurally validated FXBR v1 buffer into the B-Rep arena.
/// On `0`, `rt.last_blob` holds `[u64 handle]` (8 bytes LE).
/// On `1`, `rt.last_blob` holds structured `BevelError` JSON.
#[no_mangle]
pub extern "C" fn mk_brep_import_fxbr(ptr: u32, len: u32) -> i32 {
    let raw = unsafe { read_bytes(ptr, len) };
    finish_status(run_import_fxbr(raw))
}

/// Import an FXBR v1 buffer into the B-Rep arena without running `structure_error`,
/// allowing validation/healing/structure checks on damaged shapes.
/// On `0`, `rt.last_blob` holds `[u64 handle]` (8 bytes LE).
#[no_mangle]
pub extern "C" fn mk_brep_import_fxbr_unchecked(ptr: u32, len: u32) -> i32 {
    let raw = unsafe { read_bytes(ptr, len) };
    finish_status(run_import_fxbr_unchecked(raw))
}

/// Export a retained B-Rep shape handle as FXBR v1 bytes in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_brep_export_fxbr(handle: u64) -> i32 {
    let res = with_brep_shape(handle, |shape| (0, encode_fxbr(shape)))
        .ok_or_else(KernelError::invalid_handle);
    finish_status(res)
}

/// Release a retained B-Rep shape handle from the arena. Returns `0` if freed, `-1` if invalid.
#[no_mangle]
pub extern "C" fn mk_brep_free(handle: u64) -> i32 {
    BREP_ARENA.with(|cell| {
        if cell.borrow_mut().arena.remove(Handle(handle)).is_some() {
            0
        } else {
            -1
        }
    })
}

/// Number of live retained B-Rep shapes currently in the arena.
#[no_mangle]
pub extern "C" fn mk_brep_live_count() -> u32 {
    BREP_ARENA.with(|cell| cell.borrow().arena.live_count() as u32)
}

/// Strictly deserialize a canonical `forgeax-brep` v1 JSON UTF-8 buffer into the arena.
/// On `0`, `rt.last_blob` holds `[u64 handle, u32 fxbr_len, u32 0, ...fxbr_bytes]`.
/// On `1`, `rt.last_blob` holds structured `BevelError` JSON.
#[no_mangle]
pub extern "C" fn mk_brep_deserialize_json(ptr: u32, len: u32) -> i32 {
    let raw = unsafe { read_bytes(ptr, len) };
    finish_status(run_deserialize_json(raw))
}

/// Strictly serialize a retained B-Rep shape into canonical `-0`-preserving `forgeax-brep` v1 JSON.
/// On `0`, `rt.last_blob` holds UTF-8 JSON bytes. On `1`, `rt.last_blob` holds `BevelError` JSON.
#[no_mangle]
pub extern "C" fn mk_brep_serialize_json(handle: u64) -> i32 {
    let res = with_brep_shape(handle, |shape| {
        match run_counted(|| try_serialize_shape_json(shape)) {
            Ok(json) => (0, json.into_bytes()),
            Err(be) => (1, serialize_bevel_err(&be)),
        }
    })
    .ok_or_else(KernelError::invalid_handle);
    finish_status(res)
}

/// Snapshot the 10 deterministic `brep::ops::OpCounts` counters as 10 little-endian `f64`s
/// (80 bytes in `rt.last_blob`). When `reset != 0`, zeroes the accumulator after snapshotting.
#[no_mangle]
pub extern "C" fn mk_brep_ops_snapshot(reset: u32) -> i32 {
    let counts = BREP_OPS_ACCUM.with(|accum| {
        let mut guard = accum.borrow_mut();
        let snap = *guard;
        if reset != 0 {
            *guard = OpCounts::default();
        }
        snap
    });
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
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        rt.last_blob = w.finish();
    });
    0
}

/// Check structural validity of a retained B-Rep shape.
/// Returns `0` when valid, `1` with `BevelError` JSON in `rt.last_blob` when broken.
#[no_mangle]
pub extern "C" fn mk_brep_structure_error(handle: u64) -> i32 {
    let res = with_brep_shape(handle, |shape| match run_counted(|| structure_error(shape)) {
        None => (0, Vec::new()),
        Some(be) => (1, serialize_bevel_err(&be)),
    })
    .ok_or_else(KernelError::invalid_handle);
    finish_status(res)
}

/// Full structural, topological, and geometric validation of a retained B-Rep shape.
/// Writes `ValidationReport` JSON to `rt.last_blob` and returns `0`.
#[no_mangle]
pub extern "C" fn mk_brep_validate(handle: u64, has_density: u32, density: f64) -> i32 {
    let options = ValidationOptions {
        density: (has_density != 0).then_some(density),
    };
    let res = with_brep_shape(handle, |shape| {
        let report = run_counted(|| validate_with_options(shape, options));
        (0, report.to_json().into_bytes())
    })
    .ok_or_else(KernelError::invalid_handle);
    finish_status(res)
}

/// Closed-form Gauss-Legendre measurement on a retained B-Rep shape.
/// `mode`: `0=measure`, `1=measure_volume`, `2=measure_trimmed_face`, `3=measure_trimmed_volume`.
#[no_mangle]
pub extern "C" fn mk_brep_measure(handle: u64, mode: u32, face_index: u32) -> i32 {
    let res = with_brep_shape(handle, |shape| run_measure(shape, mode, face_index))
        .ok_or_else(KernelError::invalid_handle)
        .and_then(|inner| inner);
    finish_status(res)
}

/// Declarative face selection (`select_faces`, `select_face`, `face_reference`).
#[no_mangle]
pub extern "C" fn mk_brep_select(handle: u64, payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    let res = with_brep_shape(handle, |shape| run_select(shape, raw))
        .ok_or_else(KernelError::invalid_handle)
        .and_then(|inner| inner);
    finish_status(res)
}

/// Rigid-body transform of a retained B-Rep shape.
/// On `0`, `rt.last_blob` holds `[u64 handle, u32 fxbr_len, u32 0, ...fxbr_bytes]`.
#[no_mangle]
pub extern "C" fn mk_brep_transform(handle: u64, payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_transform(handle, raw))
}

/// Exact B-Rep primitive builders: `0=box, 1=cylinder, 2=cone, 3=sphere, 4=torus, 5=extrude, 6=revolve`.
/// On `0`, `rt.last_blob` holds `[u64 handle, u32 fxbr_len, u32 0, ...fxbr_bytes]`.
#[no_mangle]
pub extern "C" fn mk_brep_build(op_id: u32, payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_build(op_id, raw))
}

/// Cross-edge G0/G1/G2 continuity measurement on a retained B-Rep shape.
/// Writes `ContinuityReport` JSON to `rt.last_blob` on `0`.
#[no_mangle]
pub extern "C" fn mk_brep_continuity(handle: u64, payload_ptr: u32, payload_len: u32) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    let res = with_brep_shape(handle, |shape| run_continuity(shape, raw))
        .ok_or_else(KernelError::invalid_handle)
        .and_then(|inner| inner);
    finish_status(res)
}

/// Feature constraint derivation (`op_id=0`) and inspection (`op_id=1`).
/// Writes JSON payload to `rt.last_blob` on `0`.
#[no_mangle]
pub extern "C" fn mk_brep_feature_constraints(
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    let res = with_brep_shape(handle, |shape| run_feature_constraints(shape, raw))
        .ok_or_else(KernelError::invalid_handle)
        .and_then(|inner| inner);
    finish_status(res)
}

/// Convert analytic/NURBS faces of a retained B-Rep shape to normalized NURBS diagnostic patches.
/// `arc_degrees`: `0` for default (`90`), or `90` / `120`.
#[no_mangle]
pub extern "C" fn mk_brep_shape_surfaces(handle: u64, arc_degrees: u32) -> i32 {
    let res = with_brep_shape(handle, |shape| {
        if arc_degrees != 0 && arc_degrees != 90 && arc_degrees != 120 {
            let be = BevelError {
                code: "model-invalid-argument",
                message: "arcDegrees is 90 or 120".to_string(),
                detail_json: format!("{{\"arcDegrees\":{arc_degrees}}}"),
                hint: None,
            };
            return (1, serialize_bevel_err(&be));
        }
        let opts = ShapeSurfacesOptions {
            arc_degrees: (arc_degrees != 0).then_some(arc_degrees as u16),
        };
        match run_counted(|| shape_surfaces_with_options(shape, opts)) {
            Ok(ss) => (0, encode_shape_surfaces(&ss)),
            Err(be) => (1, serialize_bevel_err(&be)),
        }
    })
    .ok_or_else(KernelError::invalid_handle);
    finish_status(res)
}

/// Direct B-Rep edits: `0=delete_faces, 1=merge_faces, 2=merge_edges, 3=split_edge,
/// 4=split_face, 5=replace_face, 6=hole_loops, 7=remove_hole, 8=simplify`.
#[no_mangle]
pub extern "C" fn mk_brep_edit(
    op_id: u32,
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_edit(op_id, handle, raw))
}

/// Defect detection (`op_id=0`) and bounded-tolerance healing (`op_id=1`).
#[no_mangle]
pub extern "C" fn mk_brep_heal(
    op_id: u32,
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_heal(op_id, handle, raw))
}

/// Edge/polygon/chord splits: `0=split_edge_at, 1=split_planar_polygon, 2=boundary_sites,
/// 3=split_face_along_chord, 4=split_face_at_vertices`.
#[no_mangle]
pub extern "C" fn mk_brep_split(
    op_id: u32,
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    let raw = unsafe { read_bytes(payload_ptr, payload_len) };
    finish_status(run_split(op_id, handle, raw))
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn last_blob() -> Vec<u8> {
        RT.with(|rt| rt.borrow().last_blob.clone())
    }

    fn read_u64_le(b: &[u8]) -> u64 {
        u64::from_le_bytes(b[0..8].try_into().unwrap())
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
    fn arena_lifecycle_fxbr_and_json_roundtrip() {
        let before = mk_brep_live_count();
        let payload = make_box_payload([2.0, 3.0, 4.0], Some("plate"));
        let (st, blob) = run_build(BUILD_OP_BOX, &payload).unwrap();
        assert_eq!(st, 0);
        let h1 = read_u64_le(&blob);
        assert_ne!(h1, 0);
        assert_eq!(mk_brep_live_count(), before + 1);

        // Export FXBR and re-import strictly
        assert_eq!(mk_brep_export_fxbr(h1), 0);
        let fxbr = last_blob();
        let (st2, blob2) = run_import_fxbr(&fxbr).unwrap();
        assert_eq!(st2, 0);
        let h2 = read_u64_le(&blob2);
        assert_ne!(h2, h1);
        assert_eq!(mk_brep_live_count(), before + 2);

        // Borrow both handles together (including self-pair)
        assert!(with_brep_shapes2(h1, h2, |a, b| a == b).unwrap());
        assert!(with_brep_shapes2(h1, h1, |a, b| a == b).unwrap());

        // Canonical JSON serialize + deserialize
        assert_eq!(mk_brep_serialize_json(h1), 0);
        let json = last_blob();
        assert!(std::str::from_utf8(&json)
            .unwrap()
            .contains("\"format\":\"forgeax-brep\""));
        let (st3, blob3) = run_deserialize_json(&json).unwrap();
        assert_eq!(st3, 0);
        let h3 = read_u64_le(&blob3);
        assert!(with_brep_shapes2(h1, h3, |a, b| a == b).unwrap());

        // Free handles cleanly and verify invalid handle rejected
        assert_eq!(mk_brep_free(h1), 0);
        assert_eq!(mk_brep_free(h1), -1);
        assert_eq!(mk_brep_free(h2), 0);
        assert_eq!(mk_brep_free(h3), 0);
        assert_eq!(mk_brep_live_count(), before);
        assert!(mk_brep_export_fxbr(h1) < 0);
    }

    #[test]
    fn unchecked_import_allows_structure_error_and_validate_on_broken_shape() {
        let mut broken = build_box(&BoxOptions {
            size: [1.0, 1.0, 1.0],
            ..Default::default()
        })
        .unwrap();
        broken.tol = 1e-12; // below TOL_FLOOR
        let fxbr = encode_fxbr(&broken);

        // Strict import rejects it with status=1
        let (st, err_blob) = run_import_fxbr(&fxbr).unwrap();
        assert_eq!(st, 1);
        assert!(String::from_utf8(err_blob)
            .unwrap()
            .contains("\"brep\":\"brep-bad-argument\""));

        // Unchecked import succeeds, and structure_error + validate report the exact defect
        let (st_u, blob_u) = run_import_fxbr_unchecked(&fxbr).unwrap();
        assert_eq!(st_u, 0);
        let h = read_u64_le(&blob_u);
        assert_eq!(mk_brep_structure_error(h), 1);
        assert!(String::from_utf8(last_blob())
            .unwrap()
            .contains("\"brep\":\"brep-bad-argument\""));

        assert_eq!(mk_brep_validate(h, 0, 0.0), 0);
        assert!(String::from_utf8(last_blob())
            .unwrap()
            .contains("\"ok\":false"));
        assert_eq!(mk_brep_free(h), 0);
    }

    #[test]
    fn validate_measure_select_transform_continuity_constraints_and_surfaces() {
        let _ = mk_brep_ops_snapshot(1); // reset op counters

        let payload = make_box_payload([2.0, 3.0, 4.0], Some("case"));
        let (st, blob) = run_build(BUILD_OP_BOX, &payload).unwrap();
        assert_eq!(st, 0);
        let h = read_u64_le(&blob);

        // Validate with density
        assert_eq!(mk_brep_validate(h, 1, 2.0), 0);
        let vjson = String::from_utf8(last_blob()).unwrap();
        assert!(vjson.contains("\"ok\":true"));
        assert!(vjson.contains("\"volume\":24"));
        assert!(vjson.contains("\"mass\":48"));

        // Op counts must have recorded finite_checks > 0
        assert_eq!(mk_brep_ops_snapshot(0), 0);
        let ops_blob = last_blob();
        assert_eq!(ops_blob.len(), 80);
        let counts = BinReader::new(&ops_blob).f64_vec(10).unwrap();
        assert!(counts[9] > 0.0, "expected finite_checks > 0");

        // Measure all 4 modes
        assert_eq!(mk_brep_measure(h, MEASURE_MODE_SHAPE, 0), 0);
        let m_blob = last_blob();
        let mut mr = BinReader::new(&m_blob);
        let area = mr.f64().unwrap();
        let vol = mr.f64().unwrap();
        assert!((area - 52.0).abs() < 1e-12);
        assert!((vol - 24.0).abs() < 1e-12);

        assert_eq!(mk_brep_measure(h, MEASURE_MODE_VOLUME, 0), 0);
        let vol_blob = last_blob();
        let vol2 = BinReader::new(&vol_blob).f64().unwrap();
        assert_eq!(vol.to_bits(), vol2.to_bits());

        assert_eq!(mk_brep_measure(h, MEASURE_MODE_TRIMMED_FACE, 0), 0);
        assert_eq!(last_blob().len(), 40);
        assert_eq!(mk_brep_measure(h, MEASURE_MODE_TRIMMED_VOLUME, 0), 0);
        assert_eq!(last_blob().len(), 8);

        // Select faces by normal +z
        let mut sw = BinWriter::with_capacity(96);
        sw.push_u32(SELECT_OP_FACE);
        sw.push_u32(SELECT_FLAG_NORMAL);
        sw.push_u32(0);
        sw.push_u32(0);
        sw.push_u32(0);
        sw.push_u32(0);
        sw.push_p3([0.0, 0.0, 1.0]);
        sw.push_f64(0.0);
        sw.push_p3([0.0; 3]);
        sw.push_f64(0.0);
        let sp = sw.finish();
        let (sst, sblob) = with_brep_shape(h, |s| run_select(s, &sp)).unwrap().unwrap();
        assert_eq!(sst, 0);
        let top_face = BinReader::new(&sblob).u32().unwrap();

        let mut rw = BinWriter::with_capacity(8);
        rw.push_u32(SELECT_OP_REFERENCE);
        rw.push_u32(top_face);
        let rp = rw.finish();
        let (rst, rblob) = with_brep_shape(h, |s| run_select(s, &rp)).unwrap().unwrap();
        assert_eq!(rst, 0);
        let fr = BinReader::new(&rblob).f64_vec(6).unwrap();
        assert!((fr[2] - 2.0).abs() < 1e-12);
        assert!((fr[5] - 1.0).abs() < 1e-12);

        // Rigid transform (translate by [10, 0, 0]) and invalid reflection
        let mut tw = BinWriter::with_capacity(96);
        tw.push_p3([1.0, 0.0, 0.0]);
        tw.push_p3([0.0, 1.0, 0.0]);
        tw.push_p3([0.0, 0.0, 1.0]);
        tw.push_p3([10.0, 0.0, 0.0]);
        let tp = tw.finish();
        let (tst, tblob) = run_transform(h, &tp).unwrap();
        assert_eq!(tst, 0);
        let h_moved = read_u64_le(&tblob);
        assert_eq!(mk_brep_measure(h_moved, MEASURE_MODE_SHAPE, 0), 0);
        let m2_blob = last_blob();
        let mut mr2 = BinReader::new(&m2_blob);
        let _ = mr2.f64().unwrap();
        let _ = mr2.f64().unwrap();
        assert_eq!(mr2.u32().unwrap(), 1);
        let _ = mr2.u32().unwrap();
        let _ = mr2.u32().unwrap();
        let _ = mr2.u32().unwrap();
        let c = mr2.p3().unwrap();
        assert!((c[0] - 10.0).abs() < 1e-12);

        let mut bad_tw = BinWriter::with_capacity(96);
        bad_tw.push_p3([-1.0, 0.0, 0.0]);
        bad_tw.push_p3([0.0, 1.0, 0.0]);
        bad_tw.push_p3([0.0, 0.0, 1.0]);
        bad_tw.push_p3([0.0, 0.0, 0.0]);
        let bad_tp = bad_tw.finish();
        let (btst, _) = run_transform(h, &bad_tp).unwrap();
        assert_eq!(btst, 1);

        // Continuity & Feature Constraints
        let (cst, cblob) = with_brep_shape(h, |s| run_continuity(s, &[]))
            .unwrap()
            .unwrap();
        assert_eq!(cst, 0);
        assert!(String::from_utf8(cblob).unwrap().contains("\"G0\":12"));

        let (fcst, fcblob) = with_brep_shape(h, |s| run_feature_constraints(s, &[]))
            .unwrap()
            .unwrap();
        assert_eq!(fcst, 0);
        assert!(String::from_utf8(fcblob)
            .unwrap()
            .contains("\"align-tangent\""));

        let mut iw = BinWriter::with_capacity(40);
        iw.push_u32(CONSTRAINT_OP_INSPECT);
        iw.push_u32(0);
        iw.push_u32(0);
        iw.push_u32(0);
        iw.push_f64(0.0);
        iw.push_f64(0.0);
        iw.push_f64(0.0);
        let ip = iw.finish();
        let (ist, iblob) = with_brep_shape(h, |s| run_feature_constraints(s, &ip))
            .unwrap()
            .unwrap();
        assert_eq!(ist, 0);
        assert!(String::from_utf8(iblob)
            .unwrap()
            .contains("\"sharp-edge\":12"));

        // Shape surfaces (default 90 & invalid 45)
        assert_eq!(mk_brep_shape_surfaces(h, 0), 0);
        let ss_blob = last_blob();
        let mut ssr = BinReader::new(&ss_blob);
        assert_eq!(ssr.u32().unwrap(), 6);
        assert_eq!(ssr.u32().unwrap(), 0);
        assert_eq!(mk_brep_shape_surfaces(h, 45), 1);

        assert_eq!(mk_brep_free(h), 0);
        assert_eq!(mk_brep_free(h_moved), 0);
    }

    #[test]
    fn build_all_primitives_edit_heal_and_split_roundtrip() {
        let make_hdr = || {
            let mut w = BinWriter::with_capacity(64);
            w.push_u32(0);
            w.push_u32(0);
            w.push_u32(0);
            w.push_u32(0);
            w.push_f64(0.0);
            w.push_f64(0.0);
            w
        };

        let mut cw = make_hdr();
        cw.push_f64(1.0);
        cw.push_f64(2.0);
        let cp = cw.finish();
        let (st, blob) = run_build(BUILD_OP_CYLINDER, &cp).unwrap();
        assert_eq!(st, 0);
        assert_eq!(mk_brep_free(read_u64_le(&blob)), 0);

        let (st, blob) = run_build(BUILD_OP_CONE, &cp).unwrap();
        assert_eq!(st, 0);
        assert_eq!(mk_brep_free(read_u64_le(&blob)), 0);

        let mut spw = make_hdr();
        spw.push_f64(1.5);
        let spp = spw.finish();
        let (st, blob) = run_build(BUILD_OP_SPHERE, &spp).unwrap();
        assert_eq!(st, 0);
        assert_eq!(mk_brep_free(read_u64_le(&blob)), 0);

        let mut tw = make_hdr();
        tw.push_f64(3.0);
        tw.push_f64(0.5);
        let tp = tw.finish();
        let (st, blob) = run_build(BUILD_OP_TORUS, &tp).unwrap();
        assert_eq!(st, 0);
        assert_eq!(mk_brep_free(read_u64_le(&blob)), 0);

        // Extrude with a through hole
        let mut ew = make_hdr();
        ew.push_f64(2.0);
        ew.push_u32(4);
        ew.push_u32(1);
        for p in [[-2.0, -2.0], [2.0, -2.0], [2.0, 2.0], [-2.0, 2.0]] {
            ew.push_p2(p);
        }
        ew.push_u32(4);
        ew.push_u32(0);
        for p in [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]] {
            ew.push_p2(p);
        }
        let ep = ew.finish();
        let (st, blob) = run_build(BUILD_OP_EXTRUDE, &ep).unwrap();
        assert_eq!(st, 0);
        let h_ext = read_u64_le(&blob);

        // hole_loops on face 0 (bottom)
        let mut hlw = BinWriter::with_capacity(4);
        hlw.push_u32(0);
        let hlp = hlw.finish();
        let (hst, hblob) = run_edit(EDIT_OP_HOLE_LOOPS, h_ext, &hlp).unwrap();
        assert_eq!(hst, 0);
        let hole_loop_id = BinReader::new(&hblob).u32().unwrap();

        // remove_hole
        let mut rhw = BinWriter::with_capacity(8);
        rhw.push_u32(0);
        rhw.push_u32(hole_loop_id);
        let rhp = rhw.finish();
        let (rhst, rhblob) = run_edit(EDIT_OP_REMOVE_HOLE, h_ext, &rhp).unwrap();
        assert_eq!(rhst, 0);
        let h_filled = read_u64_le(&rhblob);
        assert_eq!(mk_brep_validate(h_filled, 0, 0.0), 0);
        assert!(String::from_utf8(last_blob())
            .unwrap()
            .contains("\"ok\":true"));

        // split_face -> simplify -> delete_faces
        let mut sfw = BinWriter::with_capacity(16);
        sfw.push_u32(0);
        sfw.push_u32(0); // U axis
        sfw.push_f64(0.0);
        let sfp = sfw.finish();
        let (sfst, sfblob) = run_edit(EDIT_OP_SPLIT_FACE, h_filled, &sfp).unwrap();
        assert_eq!(sfst, 0);
        let h_split = read_u64_le(&sfblob);

        let (smst, smblob) = run_edit(EDIT_OP_SIMPLIFY, h_split, &[]).unwrap();
        assert_eq!(smst, 0);
        let h_simp = read_u64_le(&smblob);
        assert_eq!(with_brep_shape(h_simp, |s| s.faces.len()).unwrap(), 6);

        let mut dfw = BinWriter::with_capacity(8);
        dfw.push_u32(1);
        dfw.push_u32(0);
        let dfp = dfw.finish();
        let (dfst, dfblob) = run_edit(EDIT_OP_DELETE_FACES, h_simp, &dfp).unwrap();
        assert_eq!(dfst, 0);
        let h_del = read_u64_le(&dfblob);
        assert_eq!(with_brep_shape(h_del, |s| s.faces.len()).unwrap(), 5);

        // split_edge -> merge_edges roundtrip
        let (e_tmid, e_orig_count) =
            with_brep_shape(h_simp, |s| (0.5 * (s.edges[0].t0 + s.edges[0].t1), s.edges.len()))
                .unwrap();
        let mut sedw = BinWriter::with_capacity(16);
        sedw.push_u32(0);
        sedw.push_u32(0);
        sedw.push_f64(e_tmid);
        let (sedst, sedblob) = run_edit(EDIT_OP_SPLIT_EDGE, h_simp, &sedw.finish()).unwrap();
        assert_eq!(sedst, 0);
        let h_es = read_u64_le(&sedblob);
        let last_edge = with_brep_shape(h_es, |s| s.edges.len() - 1).unwrap();
        let mut mew = BinWriter::with_capacity(8);
        mew.push_u32(0);
        mew.push_u32(last_edge as u32);
        let (mest, meblob) = run_edit(EDIT_OP_MERGE_EDGES, h_es, &mew.finish()).unwrap();
        assert_eq!(mest, 0);
        let h_em = read_u64_le(&meblob);
        assert_eq!(with_brep_shape(h_em, |s| s.edges.len()).unwrap(), e_orig_count);

        // replace_face with coplanar plane (flipped x/y frame)
        let mut rfw = BinWriter::with_capacity(128);
        rfw.push_u32(1); // top face at z = 2
        rfw.push_u32(0); // auto pcurves
        rfw.push_u32(0); // Plane tag
        rfw.push_u32(0);
        rfw.push_p3([0.0, 0.0, 2.0]);
        rfw.push_p3([0.0, 1.0, 0.0]);
        rfw.push_p3([1.0, 0.0, 0.0]);
        rfw.push_p3([0.0, 0.0, -1.0]);
        let (rfst, rfblob) = run_edit(EDIT_OP_REPLACE_FACE, h_simp, &rfw.finish()).unwrap();
        assert_eq!(rfst, 0);
        let h_rf = read_u64_le(&rfblob);
        assert_eq!(mk_brep_validate(h_rf, 0, 0.0), 0);
        assert!(String::from_utf8(last_blob()).unwrap().contains("\"ok\":true"));

        // Heal (find_defects + heal on healthy shape)
        let (fdst, fdblob) = run_heal(HEAL_OP_FIND_DEFECTS, h_simp, &[]).unwrap();
        assert_eq!(fdst, 0);
        assert_eq!(String::from_utf8(fdblob).unwrap(), "[]");
        let (hlst, hlblob) = run_heal(HEAL_OP_HEAL, h_simp, &[]).unwrap();
        assert_eq!(hlst, 0);
        let h_healed = read_u64_le(&hlblob);

        // Split: split_planar_polygon + split_edge_at + boundary_sites + split_face_along_chord + split_face_at_vertices
        let mut ppw = BinWriter::with_capacity(128);
        ppw.push_u32(4);
        ppw.push_u32(0);
        ppw.push_u32(2);
        ppw.push_u32(0);
        ppw.push_f64(1e-6);
        for p in [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
        ] {
            ppw.push_p3(p);
        }
        let ppp = ppw.finish();
        let (ppst, ppblob) = run_split(SPLIT_OP_PLANAR_POLYGON, 0, &ppp).unwrap();
        assert_eq!(ppst, 0);
        let mut ppr = BinReader::new(&ppblob);
        assert_eq!(ppr.u32().unwrap(), 3);
        assert_eq!(ppr.u32().unwrap(), 3);

        let t_mid = with_brep_shape(h_simp, |s| 0.5 * (s.edges[0].t0 + s.edges[0].t1)).unwrap();
        let mut sew = BinWriter::with_capacity(16);
        sew.push_u32(0);
        sew.push_u32(0);
        sew.push_f64(t_mid);
        let sep = sew.finish();
        let (sest, seblob) = run_split(SPLIT_OP_EDGE_AT, h_simp, &sep).unwrap();
        assert_eq!(sest, 0);
        let h_esplit = read_u64_le(&seblob);

        // boundary_sites + split_face_along_chord on top face (face 1, z=2)
        let mut bsw = BinWriter::with_capacity(64);
        bsw.push_u32(1);
        bsw.push_u32(0);
        bsw.push_p3([0.0, 0.0, 2.0]);
        bsw.push_p3([1.0, 0.0, 0.0]);
        let bsp = bsw.finish();
        let (bsst, bsblob) = run_split(SPLIT_OP_BOUNDARY_SITES, h_simp, &bsp).unwrap();
        assert_eq!(bsst, 0);
        let mut bsr = BinReader::new(&bsblob);
        let edge_a = bsr.u32().unwrap();
        let edge_c = bsr.u32().unwrap();
        let t_a = bsr.f64().unwrap();
        let t_c = bsr.f64().unwrap();

        let mut fcw = BinWriter::with_capacity(32);
        fcw.push_u32(1);
        fcw.push_u32(edge_a);
        fcw.push_u32(edge_c);
        fcw.push_u32(0);
        fcw.push_f64(t_a);
        fcw.push_f64(t_c);
        let fcp = fcw.finish();
        let (fcst, fcblob) = run_split(SPLIT_OP_FACE_ALONG_CHORD, h_simp, &fcp).unwrap();
        assert_eq!(fcst, 0);
        let h_chord = read_u64_le(&fcblob);
        assert_eq!(with_brep_shape(h_chord, |s| s.faces.len()).unwrap(), 7);

        // split_face_at_vertices on diagonal of face 1
        let (va, vb) = with_brep_shape(h_simp, |s| {
            let lp = &s.loops[s.faces[1].loops[0]];
            let v_at = |k: usize| {
                let co = &s.coedges[lp.coedges[k]];
                let e = &s.edges[co.edge];
                if co.reversed { e.v1 } else { e.v0 }
            };
            (v_at(0), v_at(2))
        })
        .unwrap();
        let mut fvw = BinWriter::with_capacity(16);
        fvw.push_u32(1);
        fvw.push_u32(va as u32);
        fvw.push_u32(vb as u32);
        fvw.push_u32(0);
        let (fvst, fvblob) = run_split(SPLIT_OP_FACE_AT_VERTICES, h_simp, &fvw.finish()).unwrap();
        assert_eq!(fvst, 0);
        let h_vsplit = read_u64_le(&fvblob);
        assert_eq!(with_brep_shape(h_vsplit, |s| s.faces.len()).unwrap(), 7);

        // Revolve
        let mut rvw = make_hdr();
        rvw.push_u32(4);
        rvw.push_u32(0);
        for p in [[0.0, -1.0], [1.0, -1.0], [1.0, 1.0], [0.0, 1.0]] {
            rvw.push_p2(p);
        }
        let rvp = rvw.finish();
        let (st, blob) = run_build(BUILD_OP_REVOLVE, &rvp).unwrap();
        assert_eq!(st, 0);
        assert_eq!(mk_brep_free(read_u64_le(&blob)), 0);

        for h in [
            h_ext, h_filled, h_split, h_simp, h_del, h_es, h_em, h_rf, h_healed, h_esplit,
            h_chord, h_vsplit,
        ] {
            assert_eq!(mk_brep_free(h), 0);
        }
    }
}
