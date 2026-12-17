//! Binary (`FXBR` v1) and canonical JSON (`forgeax-brep` v1) wire codecs for [`BrepShape`].
//!
//! - **`FXBR` v1** (`encode_fxbr` / `decode_fxbr`): compact little-endian binary format with
//!   strict 8-byte alignment for every `f64` payload, a deduplicated UTF-8 string table for face
//!   labels and roles, and exact IEEE-754 bit preservation (including `-0.0` and subnormals).
//! - **`forgeax-brep` v1** (`serialize_shape_json` / `try_serialize_shape_json` /
//!   `deserialize_shape_json`): character-for-character match with `@forgeax/engine-modeling`'s
//!   `src/brep/serialize.ts`, including ECMA-262 shortest-round-trip floats, literal `"-0"` for
//!   negative zero, fixed key order, strict schema rejection (`brep-bad-argument` with `reason`
//!   and `path`), and post-decode structural validation via [`structure_error`].

use std::collections::BTreeMap;

use crate::brep::structure::structure_error;
use crate::brep::types::{
    brep_err, brep_fail, json_quote, BrepDetailCode, BrepShape, Coedge, Curve, Edge, Face, Frame,
    Loop, PCurve, Shell, Surface, Vertex,
};
use crate::brep::vec::{P2, P3};
use crate::nurbs::types::{NurbsCurve, NurbsSurface};
use crate::ops::bevel_full::BevelError;

/// Little-endian magic bytes `"FXBR"` (`0x5242_5846`).
pub const FXBR_MAGIC: u32 = 0x5242_5846;
/// Current `FXBR` binary wire version.
pub const FXBR_VERSION: u16 = 1;
const FXBR_HEADER_BYTES: usize = 64;

/// Canonical JSON format identifier matching `BREP_JSON_FORMAT` in `src/brep/serialize.ts`.
pub const BREP_JSON_FORMAT: &str = "forgeax-brep";
/// Canonical JSON format version matching `BREP_JSON_VERSION` in `src/brep/serialize.ts`.
pub const BREP_JSON_VERSION: u32 = 1;

// =================================================================================================
// 1. Compact binary FXBR v1
// =================================================================================================

#[inline]
fn pad_to_8(buf: &mut Vec<u8>) {
    let rem = buf.len() & 7;
    if rem != 0 {
        buf.resize(buf.len() + (8 - rem), 0);
    }
}

#[inline]
fn push_u16(buf: &mut Vec<u8>, v: u16) {
    buf.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn push_u32(buf: &mut Vec<u8>, v: u32) {
    buf.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn push_i32(buf: &mut Vec<u8>, v: i32) {
    buf.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn push_f64(buf: &mut Vec<u8>, v: f64) {
    debug_assert_eq!(buf.len() & 7, 0, "FXBR f64 payload must be 8-byte aligned");
    buf.extend_from_slice(&v.to_bits().to_le_bytes());
}

#[inline]
fn push_p2(buf: &mut Vec<u8>, p: P2) {
    push_f64(buf, p[0]);
    push_f64(buf, p[1]);
}

#[inline]
fn push_p3(buf: &mut Vec<u8>, p: P3) {
    push_f64(buf, p[0]);
    push_f64(buf, p[1]);
    push_f64(buf, p[2]);
}

#[inline]
fn push_frame(buf: &mut Vec<u8>, f: &Frame) {
    push_p3(buf, f.o);
    push_p3(buf, f.x);
    push_p3(buf, f.y);
    push_p3(buf, f.z);
}

fn push_nurbs_curve_payload(buf: &mut Vec<u8>, nc: &NurbsCurve) {
    for &p in &nc.points {
        push_p3(buf, p);
    }
    if let Some(ws) = &nc.weights {
        for &w in ws {
            push_f64(buf, w);
        }
    }
    for &k in &nc.knots {
        push_f64(buf, k);
    }
}

/// Encode `shape` into compact little-endian `FXBR` v1 bytes with 8-byte aligned `f64` payloads.
pub fn encode_fxbr(shape: &BrepShape) -> Vec<u8> {
    // Build deterministic deduplicated string table for face labels and roles.
    let mut string_to_id: BTreeMap<&str, u32> = BTreeMap::new();
    let mut strings: Vec<&str> = Vec::new();
    fn intern<'a>(
        s: &'a str,
        string_to_id: &mut BTreeMap<&'a str, u32>,
        strings: &mut Vec<&'a str>,
    ) -> u32 {
        if let Some(&id) = string_to_id.get(s) {
            id
        } else {
            let id = strings.len() as u32;
            strings.push(s);
            string_to_id.insert(s, id);
            id
        }
    }
    let face_string_ids: Vec<(u32, u32)> = shape
        .faces
        .iter()
        .map(|f| {
            (
                intern(&f.label, &mut string_to_id, &mut strings),
                intern(&f.role, &mut string_to_id, &mut strings),
            )
        })
        .collect();

    let mut out = Vec::with_capacity(256);

    // 64-byte header
    push_u32(&mut out, FXBR_MAGIC);
    push_u16(&mut out, FXBR_VERSION);
    push_u16(&mut out, 0); // flags
    push_f64(&mut out, shape.tol);
    push_f64(&mut out, shape.max_tol);
    push_u32(&mut out, shape.vertices.len() as u32);
    push_u32(&mut out, shape.curves.len() as u32);
    push_u32(&mut out, shape.surfaces.len() as u32);
    push_u32(&mut out, shape.edges.len() as u32);
    push_u32(&mut out, shape.coedges.len() as u32);
    push_u32(&mut out, shape.loops.len() as u32);
    push_u32(&mut out, shape.faces.len() as u32);
    push_u32(&mut out, shape.shells.len() as u32);
    push_u32(&mut out, strings.len() as u32);
    push_u32(&mut out, 0); // reserved
    debug_assert_eq!(out.len(), FXBR_HEADER_BYTES);

    // 1. String table
    for s in &strings {
        let bytes = s.as_bytes();
        push_u32(&mut out, bytes.len() as u32);
        out.extend_from_slice(bytes);
    }
    pad_to_8(&mut out);

    // 2. Vertices (each 32 bytes, 8-byte aligned)
    for v in &shape.vertices {
        push_p3(&mut out, v.p);
        push_f64(&mut out, v.tol);
    }

    // 3. Curves (each starts & ends 8-byte aligned)
    for c in &shape.curves {
        match c {
            Curve::Line { o, d } => {
                out.extend_from_slice(&[0u8, 0, 0, 0]);
                push_u32(&mut out, 0);
                push_p3(&mut out, *o);
                push_p3(&mut out, *d);
            }
            Curve::Circle { frame, radius } => {
                out.extend_from_slice(&[1u8, 0, 0, 0]);
                push_u32(&mut out, 0);
                push_frame(&mut out, frame);
                push_f64(&mut out, *radius);
            }
            Curve::Ellipse { frame, a, b } => {
                out.extend_from_slice(&[2u8, 0, 0, 0]);
                push_u32(&mut out, 0);
                push_frame(&mut out, frame);
                push_f64(&mut out, *a);
                push_f64(&mut out, *b);
            }
            Curve::Nurbs(nc) => {
                let flags = u8::from(nc.weights.is_some());
                out.extend_from_slice(&[3u8, flags, 0, 0]);
                push_u32(&mut out, nc.degree as u32);
                push_u32(&mut out, nc.points.len() as u32);
                push_u32(&mut out, nc.knots.len() as u32);
                push_nurbs_curve_payload(&mut out, nc);
            }
        }
    }

    // 4. Surfaces (each starts & ends 8-byte aligned)
    for s in &shape.surfaces {
        match s {
            Surface::Plane { frame } => {
                out.extend_from_slice(&[0u8, 0, 0, 0]);
                push_u32(&mut out, 0);
                push_frame(&mut out, frame);
            }
            Surface::Cylinder { frame, radius } => {
                out.extend_from_slice(&[1u8, 0, 0, 0]);
                push_u32(&mut out, 0);
                push_frame(&mut out, frame);
                push_f64(&mut out, *radius);
            }
            Surface::Sphere { frame, radius } => {
                out.extend_from_slice(&[2u8, 0, 0, 0]);
                push_u32(&mut out, 0);
                push_frame(&mut out, frame);
                push_f64(&mut out, *radius);
            }
            Surface::Cone {
                frame,
                radius,
                half_angle,
            } => {
                out.extend_from_slice(&[3u8, 0, 0, 0]);
                push_u32(&mut out, 0);
                push_frame(&mut out, frame);
                push_f64(&mut out, *radius);
                push_f64(&mut out, *half_angle);
            }
            Surface::Torus {
                frame,
                major,
                minor,
            } => {
                out.extend_from_slice(&[4u8, 0, 0, 0]);
                push_u32(&mut out, 0);
                push_frame(&mut out, frame);
                push_f64(&mut out, *major);
                push_f64(&mut out, *minor);
            }
            Surface::Nurbs(ns) => {
                let flags = u8::from(ns.weights.is_some());
                out.extend_from_slice(&[5u8, flags, 0, 0]);
                push_u32(&mut out, ns.degree_u as u32);
                push_u32(&mut out, ns.degree_v as u32);
                push_u32(&mut out, ns.nu as u32);
                push_u32(&mut out, ns.nv as u32);
                push_u32(&mut out, ns.knots_u.len() as u32);
                push_u32(&mut out, ns.knots_v.len() as u32);
                push_u32(&mut out, 0); // pad to 8 bytes
                for &p in &ns.points {
                    push_p3(&mut out, p);
                }
                if let Some(ws) = &ns.weights {
                    for &w in ws {
                        push_f64(&mut out, w);
                    }
                }
                for &k in &ns.knots_u {
                    push_f64(&mut out, k);
                }
                for &k in &ns.knots_v {
                    push_f64(&mut out, k);
                }
            }
        }
    }

    // 5. Edges (each 40 bytes, 8-byte aligned)
    for e in &shape.edges {
        push_i32(&mut out, e.curve);
        push_u32(&mut out, e.v0 as u32);
        push_u32(&mut out, e.v1 as u32);
        push_u32(&mut out, 0);
        push_f64(&mut out, e.t0);
        push_f64(&mut out, e.t1);
        push_f64(&mut out, e.tol);
    }

    // 6. Coedges (each starts & ends 8-byte aligned)
    for co in &shape.coedges {
        push_u32(&mut out, co.edge as u32);
        let rev = u8::from(co.reversed);
        match &co.pcurve {
            PCurve::Line { o, d } => {
                out.extend_from_slice(&[rev, 0u8, 0u8, 0u8]);
                push_p2(&mut out, *o);
                push_p2(&mut out, *d);
            }
            PCurve::Circle { c, r, phase, dir } => {
                out.extend_from_slice(&[rev, 1u8, 0u8, *dir as u8]);
                push_p2(&mut out, *c);
                push_f64(&mut out, *r);
                push_f64(&mut out, *phase);
            }
            PCurve::Nurbs(nc) => {
                let flags = u8::from(nc.weights.is_some());
                out.extend_from_slice(&[rev, 2u8, flags, 0u8]);
                push_u32(&mut out, nc.degree as u32);
                push_u32(&mut out, nc.points.len() as u32);
                push_u32(&mut out, nc.knots.len() as u32);
                push_u32(&mut out, 0);
                push_nurbs_curve_payload(&mut out, nc);
            }
        }
    }

    // 7. Loops
    for lp in &shape.loops {
        out.extend_from_slice(&[u8::from(lp.outer), 0, 0, 0]);
        push_u32(&mut out, lp.coedges.len() as u32);
        for &c in &lp.coedges {
            push_u32(&mut out, c as u32);
        }
    }

    // 8. Faces
    for (i, f) in shape.faces.iter().enumerate() {
        let (label_id, role_id) = face_string_ids[i];
        push_u32(&mut out, f.surface as u32);
        out.extend_from_slice(&[u8::from(f.reversed), 0, 0, 0]);
        push_u32(&mut out, label_id);
        push_u32(&mut out, role_id);
        push_u32(&mut out, f.loops.len() as u32);
        for &l in &f.loops {
            push_u32(&mut out, l as u32);
        }
    }

    // 9. Shells
    for sh in &shape.shells {
        push_u32(&mut out, sh.faces.len() as u32);
        for &f in &sh.faces {
            push_u32(&mut out, f as u32);
        }
    }

    pad_to_8(&mut out);
    out
}

fn fxbr_err(reason: &str, detail: &str) -> BevelError {
    brep_err(
        BrepDetailCode::BadArgument,
        format!("a valid FXBR v{FXBR_VERSION} buffer ({reason})"),
        Some(&format!("\"reason\":{}{}", json_quote(reason), detail)),
    )
}

struct BinReader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.pos)
    }

    fn ensure(&self, n: usize) -> Result<(), BevelError> {
        if self.remaining() < n {
            return Err(fxbr_err(
                "truncated-buffer",
                &format!(",\"offset\":{},\"needed\":{n}", self.pos),
            ));
        }
        Ok(())
    }

    fn read_bytes(&mut self, n: usize) -> Result<&'a [u8], BevelError> {
        self.ensure(n)?;
        let s = &self.bytes[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }

    fn read_u8(&mut self) -> Result<u8, BevelError> {
        Ok(self.read_bytes(1)?[0])
    }

    fn read_u16(&mut self) -> Result<u16, BevelError> {
        let s = self.read_bytes(2)?;
        Ok(u16::from_le_bytes([s[0], s[1]]))
    }

    fn read_u32(&mut self) -> Result<u32, BevelError> {
        let s = self.read_bytes(4)?;
        Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }

    fn read_i32(&mut self) -> Result<i32, BevelError> {
        let s = self.read_bytes(4)?;
        Ok(i32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }

    fn read_f64(&mut self) -> Result<f64, BevelError> {
        if (self.pos & 7) != 0 {
            return Err(fxbr_err("unaligned-f64", &format!(",\"offset\":{}", self.pos)));
        }
        let s = self.read_bytes(8)?;
        let bits = u64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]);
        Ok(f64::from_bits(bits))
    }

    fn read_p2(&mut self) -> Result<P2, BevelError> {
        Ok([self.read_f64()?, self.read_f64()?])
    }

    fn read_p3(&mut self) -> Result<P3, BevelError> {
        Ok([self.read_f64()?, self.read_f64()?, self.read_f64()?])
    }

    fn read_frame(&mut self) -> Result<Frame, BevelError> {
        Ok(Frame {
            o: self.read_p3()?,
            x: self.read_p3()?,
            y: self.read_p3()?,
            z: self.read_p3()?,
        })
    }

    fn skip_pad_to_8(&mut self) -> Result<(), BevelError> {
        let rem = self.pos & 7;
        if rem != 0 {
            let pad = self.read_bytes(8 - rem)?;
            if pad.iter().any(|&b| b != 0) {
                return Err(fxbr_err("non-zero-padding", &format!(",\"offset\":{}", self.pos)));
            }
        }
        Ok(())
    }

    fn read_bool_byte(&mut self) -> Result<bool, BevelError> {
        match self.read_u8()? {
            0 => Ok(false),
            1 => Ok(true),
            v => Err(fxbr_err("invalid-bool", &format!(",\"value\":{v}"))),
        }
    }

    fn read_nurbs_curve_payload(
        &mut self,
        degree: usize,
        has_weights: bool,
        point_count: usize,
        knot_count: usize,
    ) -> Result<NurbsCurve, BevelError> {
        let p_bytes = point_count
            .checked_mul(24)
            .ok_or_else(|| fxbr_err("count-overflow", ""))?;
        let w_bytes = if has_weights {
            point_count
                .checked_mul(8)
                .ok_or_else(|| fxbr_err("count-overflow", ""))?
        } else {
            0
        };
        let k_bytes = knot_count
            .checked_mul(8)
            .ok_or_else(|| fxbr_err("count-overflow", ""))?;
        let total = p_bytes
            .checked_add(w_bytes)
            .and_then(|v| v.checked_add(k_bytes))
            .ok_or_else(|| fxbr_err("count-overflow", ""))?;
        self.ensure(total)?;

        let mut points = Vec::with_capacity(point_count);
        for _ in 0..point_count {
            points.push(self.read_p3()?);
        }
        let weights = if has_weights {
            let mut ws = Vec::with_capacity(point_count);
            for _ in 0..point_count {
                ws.push(self.read_f64()?);
            }
            Some(ws)
        } else {
            None
        };
        let mut knots = Vec::with_capacity(knot_count);
        for _ in 0..knot_count {
            knots.push(self.read_f64()?);
        }
        Ok(NurbsCurve {
            degree,
            points,
            weights,
            knots,
        })
    }
}

/// Decode compact `FXBR` v1 bytes into a structurally validated [`BrepShape`].
pub fn decode_fxbr(bytes: &[u8]) -> Result<BrepShape, BevelError> {
    let mut r = BinReader::new(bytes);
    r.ensure(FXBR_HEADER_BYTES)?;

    let magic = r.read_u32()?;
    if magic != FXBR_MAGIC {
        return Err(fxbr_err("invalid-magic", &format!(",\"magic\":{magic}")));
    }
    let version = r.read_u16()?;
    if version != FXBR_VERSION {
        return Err(fxbr_err(
            "unsupported-version",
            &format!(",\"version\":{version},\"supported\":{FXBR_VERSION}"),
        ));
    }
    let flags = r.read_u16()?;
    if flags != 0 {
        return Err(fxbr_err("invalid-flags", &format!(",\"flags\":{flags}")));
    }
    let tol = r.read_f64()?;
    let max_tol = r.read_f64()?;
    let vertex_count = r.read_u32()? as usize;
    let curve_count = r.read_u32()? as usize;
    let surface_count = r.read_u32()? as usize;
    let edge_count = r.read_u32()? as usize;
    let coedge_count = r.read_u32()? as usize;
    let loop_count = r.read_u32()? as usize;
    let face_count = r.read_u32()? as usize;
    let shell_count = r.read_u32()? as usize;
    let string_count = r.read_u32()? as usize;
    let reserved = r.read_u32()?;
    if reserved != 0 {
        return Err(fxbr_err("non-zero-reserved", ""));
    }

    // 1. String table
    let mut strings = Vec::with_capacity(string_count.min(r.remaining() / 4));
    for _ in 0..string_count {
        let len = r.read_u32()? as usize;
        let raw = r.read_bytes(len)?;
        let s = std::str::from_utf8(raw)
            .map_err(|_| fxbr_err("invalid-utf8", ""))?
            .to_string();
        strings.push(s);
    }
    r.skip_pad_to_8()?;

    // 2. Vertices
    let v_bytes = vertex_count
        .checked_mul(32)
        .ok_or_else(|| fxbr_err("count-overflow", ""))?;
    r.ensure(v_bytes)?;
    let mut vertices = Vec::with_capacity(vertex_count);
    for _ in 0..vertex_count {
        vertices.push(Vertex {
            p: r.read_p3()?,
            tol: r.read_f64()?,
        });
    }

    // 3. Curves
    let mut curves = Vec::with_capacity(curve_count.min(r.remaining() / 8));
    for _ in 0..curve_count {
        let tag = r.read_u8()?;
        let cflags = r.read_u8()?;
        let cres = r.read_u16()?;
        let aux = r.read_u32()?;
        if cres != 0 {
            return Err(fxbr_err("non-zero-reserved", ""));
        }
        let curve = match tag {
            0 => {
                if cflags != 0 || aux != 0 {
                    return Err(fxbr_err("invalid-curve-header", ""));
                }
                Curve::Line {
                    o: r.read_p3()?,
                    d: r.read_p3()?,
                }
            }
            1 => {
                if cflags != 0 || aux != 0 {
                    return Err(fxbr_err("invalid-curve-header", ""));
                }
                Curve::Circle {
                    frame: r.read_frame()?,
                    radius: r.read_f64()?,
                }
            }
            2 => {
                if cflags != 0 || aux != 0 {
                    return Err(fxbr_err("invalid-curve-header", ""));
                }
                Curve::Ellipse {
                    frame: r.read_frame()?,
                    a: r.read_f64()?,
                    b: r.read_f64()?,
                }
            }
            3 => {
                if cflags > 1 {
                    return Err(fxbr_err("invalid-curve-flags", ""));
                }
                let point_count = r.read_u32()? as usize;
                let knot_count = r.read_u32()? as usize;
                Curve::Nurbs(r.read_nurbs_curve_payload(
                    aux as usize,
                    cflags == 1,
                    point_count,
                    knot_count,
                )?)
            }
            _ => return Err(fxbr_err("unknown-curve-tag", &format!(",\"tag\":{tag}"))),
        };
        curves.push(curve);
    }

    // 4. Surfaces
    let mut surfaces = Vec::with_capacity(surface_count.min(r.remaining() / 8));
    for _ in 0..surface_count {
        let tag = r.read_u8()?;
        let sflags = r.read_u8()?;
        let sres = r.read_u16()?;
        let aux = r.read_u32()?;
        if sres != 0 {
            return Err(fxbr_err("non-zero-reserved", ""));
        }
        let surface = match tag {
            0 => {
                if sflags != 0 || aux != 0 {
                    return Err(fxbr_err("invalid-surface-header", ""));
                }
                Surface::Plane {
                    frame: r.read_frame()?,
                }
            }
            1 => {
                if sflags != 0 || aux != 0 {
                    return Err(fxbr_err("invalid-surface-header", ""));
                }
                Surface::Cylinder {
                    frame: r.read_frame()?,
                    radius: r.read_f64()?,
                }
            }
            2 => {
                if sflags != 0 || aux != 0 {
                    return Err(fxbr_err("invalid-surface-header", ""));
                }
                Surface::Sphere {
                    frame: r.read_frame()?,
                    radius: r.read_f64()?,
                }
            }
            3 => {
                if sflags != 0 || aux != 0 {
                    return Err(fxbr_err("invalid-surface-header", ""));
                }
                Surface::Cone {
                    frame: r.read_frame()?,
                    radius: r.read_f64()?,
                    half_angle: r.read_f64()?,
                }
            }
            4 => {
                if sflags != 0 || aux != 0 {
                    return Err(fxbr_err("invalid-surface-header", ""));
                }
                Surface::Torus {
                    frame: r.read_frame()?,
                    major: r.read_f64()?,
                    minor: r.read_f64()?,
                }
            }
            5 => {
                if sflags > 1 {
                    return Err(fxbr_err("invalid-surface-flags", ""));
                }
                let degree_u = aux as usize;
                let degree_v = r.read_u32()? as usize;
                let nu = r.read_u32()? as usize;
                let nv = r.read_u32()? as usize;
                let ku_len = r.read_u32()? as usize;
                let kv_len = r.read_u32()? as usize;
                let pad = r.read_u32()?;
                if pad != 0 {
                    return Err(fxbr_err("non-zero-padding", ""));
                }
                let count = nu
                    .checked_mul(nv)
                    .ok_or_else(|| fxbr_err("count-overflow", ""))?;
                let p_bytes = count
                    .checked_mul(24)
                    .ok_or_else(|| fxbr_err("count-overflow", ""))?;
                let w_bytes = if sflags == 1 {
                    count
                        .checked_mul(8)
                        .ok_or_else(|| fxbr_err("count-overflow", ""))?
                } else {
                    0
                };
                let ku_bytes = ku_len
                    .checked_mul(8)
                    .ok_or_else(|| fxbr_err("count-overflow", ""))?;
                let kv_bytes = kv_len
                    .checked_mul(8)
                    .ok_or_else(|| fxbr_err("count-overflow", ""))?;
                let total = p_bytes
                    .checked_add(w_bytes)
                    .and_then(|v| v.checked_add(ku_bytes))
                    .and_then(|v| v.checked_add(kv_bytes))
                    .ok_or_else(|| fxbr_err("count-overflow", ""))?;
                r.ensure(total)?;

                let mut points = Vec::with_capacity(count);
                for _ in 0..count {
                    points.push(r.read_p3()?);
                }
                let weights = if sflags == 1 {
                    let mut ws = Vec::with_capacity(count);
                    for _ in 0..count {
                        ws.push(r.read_f64()?);
                    }
                    Some(ws)
                } else {
                    None
                };
                let mut knots_u = Vec::with_capacity(ku_len);
                for _ in 0..ku_len {
                    knots_u.push(r.read_f64()?);
                }
                let mut knots_v = Vec::with_capacity(kv_len);
                for _ in 0..kv_len {
                    knots_v.push(r.read_f64()?);
                }
                Surface::Nurbs(NurbsSurface {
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
            _ => return Err(fxbr_err("unknown-surface-tag", &format!(",\"tag\":{tag}"))),
        };
        surfaces.push(surface);
    }

    // 5. Edges
    let e_bytes = edge_count
        .checked_mul(40)
        .ok_or_else(|| fxbr_err("count-overflow", ""))?;
    r.ensure(e_bytes)?;
    let mut edges = Vec::with_capacity(edge_count);
    for _ in 0..edge_count {
        let curve = r.read_i32()?;
        let v0 = r.read_u32()? as usize;
        let v1 = r.read_u32()? as usize;
        let pad = r.read_u32()?;
        if pad != 0 {
            return Err(fxbr_err("non-zero-padding", ""));
        }
        let t0 = r.read_f64()?;
        let t1 = r.read_f64()?;
        let etol = r.read_f64()?;
        edges.push(Edge {
            curve,
            t0,
            t1,
            v0,
            v1,
            tol: etol,
        });
    }

    // 6. Coedges
    let mut coedges = Vec::with_capacity(coedge_count.min(r.remaining() / 8));
    for _ in 0..coedge_count {
        let edge = r.read_u32()? as usize;
        let reversed = r.read_bool_byte()?;
        let ptag = r.read_u8()?;
        let pflags = r.read_u8()?;
        let dir_byte = r.read_u8()? as i8;
        let pcurve = match ptag {
            0 => {
                if pflags != 0 || dir_byte != 0 {
                    return Err(fxbr_err("invalid-pcurve-header", ""));
                }
                PCurve::Line {
                    o: r.read_p2()?,
                    d: r.read_p2()?,
                }
            }
            1 => {
                if pflags != 0 || (dir_byte != 1 && dir_byte != -1) {
                    return Err(fxbr_err("invalid-pcurve-header", ""));
                }
                PCurve::Circle {
                    c: r.read_p2()?,
                    r: r.read_f64()?,
                    phase: r.read_f64()?,
                    dir: dir_byte,
                }
            }
            2 => {
                if pflags > 1 || dir_byte != 0 {
                    return Err(fxbr_err("invalid-pcurve-header", ""));
                }
                let degree = r.read_u32()? as usize;
                let point_count = r.read_u32()? as usize;
                let knot_count = r.read_u32()? as usize;
                let pad = r.read_u32()?;
                if pad != 0 {
                    return Err(fxbr_err("non-zero-padding", ""));
                }
                PCurve::Nurbs(r.read_nurbs_curve_payload(
                    degree,
                    pflags == 1,
                    point_count,
                    knot_count,
                )?)
            }
            _ => return Err(fxbr_err("unknown-pcurve-tag", &format!(",\"tag\":{ptag}"))),
        };
        coedges.push(Coedge {
            edge,
            reversed,
            pcurve,
        });
    }

    // 7. Loops
    let mut loops = Vec::with_capacity(loop_count.min(r.remaining() / 8));
    for _ in 0..loop_count {
        let outer = r.read_bool_byte()?;
        let pad = r.read_bytes(3)?;
        if pad != [0, 0, 0] {
            return Err(fxbr_err("non-zero-padding", ""));
        }
        let n = r.read_u32()? as usize;
        r.ensure(n.checked_mul(4).ok_or_else(|| fxbr_err("count-overflow", ""))?)?;
        let mut lco = Vec::with_capacity(n);
        for _ in 0..n {
            lco.push(r.read_u32()? as usize);
        }
        loops.push(Loop {
            coedges: lco,
            outer,
        });
    }

    // 8. Faces
    let mut faces = Vec::with_capacity(face_count.min(r.remaining() / 20));
    for _ in 0..face_count {
        let surface = r.read_u32()? as usize;
        let reversed = r.read_bool_byte()?;
        let pad = r.read_bytes(3)?;
        if pad != [0, 0, 0] {
            return Err(fxbr_err("non-zero-padding", ""));
        }
        let label_id = r.read_u32()? as usize;
        let role_id = r.read_u32()? as usize;
        let label = strings
            .get(label_id)
            .ok_or_else(|| fxbr_err("string-index-range", &format!(",\"index\":{label_id}")))?
            .clone();
        let role = strings
            .get(role_id)
            .ok_or_else(|| fxbr_err("string-index-range", &format!(",\"index\":{role_id}")))?
            .clone();
        let n = r.read_u32()? as usize;
        r.ensure(n.checked_mul(4).ok_or_else(|| fxbr_err("count-overflow", ""))?)?;
        let mut floops = Vec::with_capacity(n);
        for _ in 0..n {
            floops.push(r.read_u32()? as usize);
        }
        faces.push(Face {
            surface,
            loops: floops,
            reversed,
            label,
            role,
        });
    }

    // 9. Shells
    let mut shells = Vec::with_capacity(shell_count.min(r.remaining() / 4));
    for _ in 0..shell_count {
        let n = r.read_u32()? as usize;
        r.ensure(n.checked_mul(4).ok_or_else(|| fxbr_err("count-overflow", ""))?)?;
        let mut sfaces = Vec::with_capacity(n);
        for _ in 0..n {
            sfaces.push(r.read_u32()? as usize);
        }
        shells.push(Shell { faces: sfaces });
    }

    r.skip_pad_to_8()?;
    if r.remaining() != 0 {
        return Err(fxbr_err(
            "trailing-bytes",
            &format!(",\"remaining\":{}", r.remaining()),
        ));
    }

    let shape = BrepShape {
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
    };

    if let Some(bad) = structure_error(&shape) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a structurally valid Shape",
            Some(&format!(
                "\"reason\":\"invalid-structure\",\"cause\":{}",
                bad.detail_json
            )),
        );
    }

    Ok(shape)
}

// =================================================================================================
// 2. Canonical JSON `forgeax-brep` v1 encoder
// =================================================================================================

/// Format a finite positive `f64` identically to ECMAScript `Number::toString(x, 10)`.
fn format_js_positive_f64(abs_x: f64, out: &mut String) {
    let sci = format!("{abs_x:e}");
    let (mantissa, exp_str) = sci.split_once('e').expect("LowerExp always contains 'e'");
    let exp: i32 = exp_str.parse().expect("valid exponent");
    let mut digits = String::with_capacity(mantissa.len());
    for b in mantissa.bytes() {
        if b != b'.' {
            digits.push(b as char);
        }
    }
    let k = digits.len() as i32;
    let n = exp + 1;

    if k <= n && n <= 21 {
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        out.push_str(&digits[..split]);
        out.push('.');
        out.push_str(&digits[split..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        if k == 1 {
            out.push_str(&digits);
        } else {
            out.push_str(&digits[..1]);
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        if exp >= 0 {
            out.push('+');
        }
        out.push_str(&exp.to_string());
    }
}

/// Format a finite `f64` for canonical `forgeax-brep` v1 JSON:
/// `-0.0` is emitted as literal `"-0"`; all other finite values match `JSON.stringify` bit-for-bit.
fn push_brep_json_num(out: &mut String, v: f64, path: &str) -> Result<(), SchemaError> {
    if !v.is_finite() {
        return Err(SchemaError::new("non-finite-number", path, ""));
    }
    if v.to_bits() == (-0.0_f64).to_bits() {
        out.push_str("\"-0\"");
        return Ok(());
    }
    if v == 0.0 {
        out.push('0');
        return Ok(());
    }
    if v < 0.0 {
        out.push('-');
        format_js_positive_f64(-v, out);
    } else {
        format_js_positive_f64(v, out);
    }
    Ok(())
}

fn push_brep_json_num_infallible(out: &mut String, v: f64) {
    if !v.is_finite() {
        out.push_str("null");
        return;
    }
    let _ = push_brep_json_num(out, v, "$");
}

#[derive(Debug)]
struct SchemaError {
    reason: &'static str,
    path: String,
    extra: String,
}

impl SchemaError {
    fn new(reason: &'static str, path: impl Into<String>, extra: impl Into<String>) -> Self {
        Self {
            reason,
            path: path.into(),
            extra: extra.into(),
        }
    }

    fn into_bevel_error(self) -> BevelError {
        let mut detail = format!(
            "\"reason\":{},\"path\":{}",
            json_quote(self.reason),
            json_quote(&self.path)
        );
        if !self.extra.is_empty() {
            detail.push(',');
            detail.push_str(&self.extra);
        }
        brep_err(
            BrepDetailCode::BadArgument,
            "a forgeax-brep document this version can read",
            Some(&detail),
        )
    }
}

struct JsonEncoder {
    out: String,
    strict: bool,
}

impl JsonEncoder {
    fn new(strict: bool) -> Self {
        Self {
            out: String::with_capacity(512),
            strict,
        }
    }

    fn num(&mut self, v: f64, path: &str) -> Result<(), SchemaError> {
        if self.strict {
            push_brep_json_num(&mut self.out, v, path)
        } else {
            push_brep_json_num_infallible(&mut self.out, v);
            Ok(())
        }
    }

    fn p2(&mut self, p: P2, path: &str) -> Result<(), SchemaError> {
        self.out.push('[');
        self.num(p[0], &format!("{path}[0]"))?;
        self.out.push(',');
        self.num(p[1], &format!("{path}[1]"))?;
        self.out.push(']');
        Ok(())
    }

    fn p3(&mut self, p: P3, path: &str) -> Result<(), SchemaError> {
        self.out.push('[');
        self.num(p[0], &format!("{path}[0]"))?;
        self.out.push(',');
        self.num(p[1], &format!("{path}[1]"))?;
        self.out.push(',');
        self.num(p[2], &format!("{path}[2]"))?;
        self.out.push(']');
        Ok(())
    }

    fn frame(&mut self, f: &Frame, path: &str) -> Result<(), SchemaError> {
        self.out.push_str("{\"o\":");
        self.p3(f.o, &format!("{path}.o"))?;
        self.out.push_str(",\"x\":");
        self.p3(f.x, &format!("{path}.x"))?;
        self.out.push_str(",\"y\":");
        self.p3(f.y, &format!("{path}.y"))?;
        self.out.push_str(",\"z\":");
        self.p3(f.z, &format!("{path}.z"))?;
        self.out.push('}');
        Ok(())
    }

    fn num_list(&mut self, vals: &[f64], path: &str) -> Result<(), SchemaError> {
        self.out.push('[');
        for (i, &v) in vals.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.num(v, &format!("{path}[{i}]"))?;
        }
        self.out.push(']');
        Ok(())
    }

    fn usize_list(&mut self, vals: &[usize]) {
        self.out.push('[');
        for (i, &v) in vals.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.out.push_str(&v.to_string());
        }
        self.out.push(']');
    }

    fn nurbs_curve(&mut self, nc: &NurbsCurve, path: &str) -> Result<(), SchemaError> {
        self.out.push_str("{\"degree\":");
        self.out.push_str(&nc.degree.to_string());
        self.out.push_str(",\"points\":[");
        for (i, &p) in nc.points.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.p3(p, &format!("{path}.points[{i}]"))?;
        }
        self.out.push(']');
        if let Some(ws) = &nc.weights {
            self.out.push_str(",\"weights\":");
            self.num_list(ws, &format!("{path}.weights"))?;
        }
        self.out.push_str(",\"knots\":");
        self.num_list(&nc.knots, &format!("{path}.knots"))?;
        self.out.push('}');
        Ok(())
    }

    fn nurbs_surface(&mut self, ns: &NurbsSurface, path: &str) -> Result<(), SchemaError> {
        self.out.push_str("{\"degreeU\":");
        self.out.push_str(&ns.degree_u.to_string());
        self.out.push_str(",\"degreeV\":");
        self.out.push_str(&ns.degree_v.to_string());
        self.out.push_str(",\"points\":[");
        for i in 0..ns.nu {
            if i > 0 {
                self.out.push(',');
            }
            self.out.push('[');
            for j in 0..ns.nv {
                if j > 0 {
                    self.out.push(',');
                }
                let idx = i * ns.nv + j;
                let p = ns.points.get(idx).copied().unwrap_or([0.0; 3]);
                self.p3(p, &format!("{path}.points[{i}][{j}]"))?;
            }
            self.out.push(']');
        }
        self.out.push(']');
        if let Some(ws) = &ns.weights {
            self.out.push_str(",\"weights\":[");
            for i in 0..ns.nu {
                if i > 0 {
                    self.out.push(',');
                }
                self.out.push('[');
                for j in 0..ns.nv {
                    if j > 0 {
                        self.out.push(',');
                    }
                    let idx = i * ns.nv + j;
                    let w = ws.get(idx).copied().unwrap_or(1.0);
                    self.num(w, &format!("{path}.weights[{i}][{j}]"))?;
                }
                self.out.push(']');
            }
            self.out.push(']');
        }
        self.out.push_str(",\"knotsU\":");
        self.num_list(&ns.knots_u, &format!("{path}.knotsU"))?;
        self.out.push_str(",\"knotsV\":");
        self.num_list(&ns.knots_v, &format!("{path}.knotsV"))?;
        self.out.push('}');
        Ok(())
    }

    fn curve(&mut self, c: &Curve, path: &str) -> Result<(), SchemaError> {
        match c {
            Curve::Line { o, d } => {
                self.out.push_str("{\"kind\":\"line\",\"o\":");
                self.p3(*o, &format!("{path}.o"))?;
                self.out.push_str(",\"d\":");
                self.p3(*d, &format!("{path}.d"))?;
                self.out.push('}');
            }
            Curve::Circle { frame, radius } => {
                self.out.push_str("{\"kind\":\"circle\",\"frame\":");
                self.frame(frame, &format!("{path}.frame"))?;
                self.out.push_str(",\"radius\":");
                self.num(*radius, &format!("{path}.radius"))?;
                self.out.push('}');
            }
            Curve::Ellipse { frame, a, b } => {
                self.out.push_str("{\"kind\":\"ellipse\",\"frame\":");
                self.frame(frame, &format!("{path}.frame"))?;
                self.out.push_str(",\"a\":");
                self.num(*a, &format!("{path}.a"))?;
                self.out.push_str(",\"b\":");
                self.num(*b, &format!("{path}.b"))?;
                self.out.push('}');
            }
            Curve::Nurbs(nc) => {
                self.out.push_str("{\"kind\":\"nurbs\",\"curve\":");
                self.nurbs_curve(nc, &format!("{path}.curve"))?;
                self.out.push('}');
            }
        }
        Ok(())
    }

    fn surface(&mut self, s: &Surface, path: &str) -> Result<(), SchemaError> {
        match s {
            Surface::Plane { frame } => {
                self.out.push_str("{\"kind\":\"plane\",\"frame\":");
                self.frame(frame, &format!("{path}.frame"))?;
                self.out.push('}');
            }
            Surface::Cylinder { frame, radius } => {
                self.out.push_str("{\"kind\":\"cylinder\",\"frame\":");
                self.frame(frame, &format!("{path}.frame"))?;
                self.out.push_str(",\"radius\":");
                self.num(*radius, &format!("{path}.radius"))?;
                self.out.push('}');
            }
            Surface::Sphere { frame, radius } => {
                self.out.push_str("{\"kind\":\"sphere\",\"frame\":");
                self.frame(frame, &format!("{path}.frame"))?;
                self.out.push_str(",\"radius\":");
                self.num(*radius, &format!("{path}.radius"))?;
                self.out.push('}');
            }
            Surface::Cone {
                frame,
                radius,
                half_angle,
            } => {
                self.out.push_str("{\"kind\":\"cone\",\"frame\":");
                self.frame(frame, &format!("{path}.frame"))?;
                self.out.push_str(",\"radius\":");
                self.num(*radius, &format!("{path}.radius"))?;
                self.out.push_str(",\"halfAngle\":");
                self.num(*half_angle, &format!("{path}.halfAngle"))?;
                self.out.push('}');
            }
            Surface::Torus {
                frame,
                major,
                minor,
            } => {
                self.out.push_str("{\"kind\":\"torus\",\"frame\":");
                self.frame(frame, &format!("{path}.frame"))?;
                self.out.push_str(",\"major\":");
                self.num(*major, &format!("{path}.major"))?;
                self.out.push_str(",\"minor\":");
                self.num(*minor, &format!("{path}.minor"))?;
                self.out.push('}');
            }
            Surface::Nurbs(ns) => {
                self.out.push_str("{\"kind\":\"nurbs\",\"surface\":");
                self.nurbs_surface(ns, &format!("{path}.surface"))?;
                self.out.push('}');
            }
        }
        Ok(())
    }

    fn pcurve(&mut self, p: &PCurve, path: &str) -> Result<(), SchemaError> {
        match p {
            PCurve::Line { o, d } => {
                self.out.push_str("{\"kind\":\"line\",\"o\":");
                self.p2(*o, &format!("{path}.o"))?;
                self.out.push_str(",\"d\":");
                self.p2(*d, &format!("{path}.d"))?;
                self.out.push('}');
            }
            PCurve::Circle { c, r, phase, dir } => {
                if self.strict && *dir != 1 && *dir != -1 {
                    return Err(SchemaError::new(
                        "bad-literal",
                        format!("{path}.dir"),
                        "\"allowed\":[1,-1]",
                    ));
                }
                self.out.push_str("{\"kind\":\"circle\",\"c\":");
                self.p2(*c, &format!("{path}.c"))?;
                self.out.push_str(",\"r\":");
                self.num(*r, &format!("{path}.r"))?;
                self.out.push_str(",\"phase\":");
                self.num(*phase, &format!("{path}.phase"))?;
                self.out.push_str(",\"dir\":");
                self.out.push_str(&dir.to_string());
                self.out.push('}');
            }
            PCurve::Nurbs(nc) => {
                self.out.push_str("{\"kind\":\"nurbs\",\"curve\":");
                self.nurbs_curve(nc, &format!("{path}.curve"))?;
                self.out.push('}');
            }
        }
        Ok(())
    }

    fn shape(&mut self, shape: &BrepShape) -> Result<(), SchemaError> {
        self.out.push_str("{\"format\":\"");
        self.out.push_str(BREP_JSON_FORMAT);
        self.out.push_str("\",\"version\":");
        self.out.push_str(&BREP_JSON_VERSION.to_string());
        self.out.push_str(",\"shape\":{\"tol\":");
        self.num(shape.tol, "$.tol")?;
        self.out.push_str(",\"maxTol\":");
        self.num(shape.max_tol, "$.maxTol")?;

        self.out.push_str(",\"vertices\":[");
        for (i, v) in shape.vertices.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.out.push_str("{\"p\":");
            self.p3(v.p, &format!("$.vertices[{i}].p"))?;
            self.out.push_str(",\"tol\":");
            self.num(v.tol, &format!("$.vertices[{i}].tol"))?;
            self.out.push('}');
        }

        self.out.push_str("],\"curves\":[");
        for (i, c) in shape.curves.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.curve(c, &format!("$.curves[{i}]"))?;
        }

        self.out.push_str("],\"surfaces\":[");
        for (i, s) in shape.surfaces.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.surface(s, &format!("$.surfaces[{i}]"))?;
        }

        self.out.push_str("],\"edges\":[");
        for (i, e) in shape.edges.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            if self.strict && e.curve < -1 {
                return Err(SchemaError::new(
                    "not-an-index",
                    format!("$.edges[{i}].curve"),
                    "\"min\":-1",
                ));
            }
            self.out.push_str("{\"curve\":");
            self.out.push_str(&e.curve.to_string());
            self.out.push_str(",\"t0\":");
            self.num(e.t0, &format!("$.edges[{i}].t0"))?;
            self.out.push_str(",\"t1\":");
            self.num(e.t1, &format!("$.edges[{i}].t1"))?;
            self.out.push_str(",\"v0\":");
            self.out.push_str(&e.v0.to_string());
            self.out.push_str(",\"v1\":");
            self.out.push_str(&e.v1.to_string());
            self.out.push_str(",\"tol\":");
            self.num(e.tol, &format!("$.edges[{i}].tol"))?;
            self.out.push('}');
        }

        self.out.push_str("],\"coedges\":[");
        for (i, c) in shape.coedges.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.out.push_str("{\"edge\":");
            self.out.push_str(&c.edge.to_string());
            self.out.push_str(",\"reversed\":");
            self.out
                .push_str(if c.reversed { "true" } else { "false" });
            self.out.push_str(",\"pcurve\":");
            self.pcurve(&c.pcurve, &format!("$.coedges[{i}].pcurve"))?;
            self.out.push('}');
        }

        self.out.push_str("],\"loops\":[");
        for (i, lp) in shape.loops.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.out.push_str("{\"coedges\":");
            self.usize_list(&lp.coedges);
            self.out.push_str(",\"outer\":");
            self.out.push_str(if lp.outer { "true" } else { "false" });
            self.out.push('}');
        }

        self.out.push_str("],\"faces\":[");
        for (i, f) in shape.faces.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.out.push_str("{\"surface\":");
            self.out.push_str(&f.surface.to_string());
            self.out.push_str(",\"loops\":");
            self.usize_list(&f.loops);
            self.out.push_str(",\"reversed\":");
            self.out
                .push_str(if f.reversed { "true" } else { "false" });
            self.out.push_str(",\"label\":");
            self.out.push_str(&json_quote(&f.label));
            self.out.push_str(",\"role\":");
            self.out.push_str(&json_quote(&f.role));
            self.out.push('}');
        }

        self.out.push_str("],\"shells\":[");
        for (i, sh) in shape.shells.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.out.push_str("{\"faces\":");
            self.usize_list(&sh.faces);
            self.out.push('}');
        }

        self.out.push_str("]}}");
        Ok(())
    }
}

/// Strictly serialize `shape` to canonical `forgeax-brep` v1 JSON matching `src/brep/serialize.ts`,
/// failing with `brep-bad-argument` on non-finite numbers or invalid literals.
pub fn try_serialize_shape_json(shape: &BrepShape) -> Result<String, BevelError> {
    let mut enc = JsonEncoder::new(true);
    enc.shape(shape).map_err(SchemaError::into_bevel_error)?;
    Ok(enc.out)
}

/// Serialize `shape` to canonical `forgeax-brep` v1 JSON matching `src/brep/serialize.ts`
/// character-for-character for all valid finite shapes.
pub fn serialize_shape_json(shape: &BrepShape) -> String {
    let mut enc = JsonEncoder::new(false);
    let _ = enc.shape(shape);
    enc.out
}

// =================================================================================================
// 3. Strict RFC 8259 JSON parser & canonical `forgeax-brep` v1 decoder
// =================================================================================================

#[derive(Debug, Clone)]
enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(Vec<(String, JsonVal)>),
}

impl JsonVal {
    fn js_typeof(&self) -> &'static str {
        match self {
            Self::Null | Self::Arr(_) | Self::Obj(_) => "object",
            Self::Bool(_) => "boolean",
            Self::Num(_) => "number",
            Self::Str(_) => "string",
        }
    }

    fn js_to_string(&self) -> String {
        match self {
            Self::Null => "null".to_string(),
            Self::Bool(b) => b.to_string(),
            Self::Num(n) => {
                if !n.is_finite() {
                    if n.is_nan() {
                        "NaN".to_string()
                    } else if *n > 0.0 {
                        "Infinity".to_string()
                    } else {
                        "-Infinity".to_string()
                    }
                } else if *n == 0.0 {
                    "0".to_string()
                } else {
                    let mut s = String::new();
                    if *n < 0.0 {
                        s.push('-');
                        format_js_positive_f64(-*n, &mut s);
                    } else {
                        format_js_positive_f64(*n, &mut s);
                    }
                    s
                }
            }
            Self::Str(s) => s.clone(),
            Self::Arr(_) => "[object Array]".to_string(),
            Self::Obj(_) => "[object Object]".to_string(),
        }
    }
}

struct JsonParser<'a> {
    src: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            src: text.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.src.len() {
            match self.src[self.pos] {
                b' ' | b'\t' | b'\n' | b'\r' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.src.get(self.pos).copied()
    }

    fn parse_root(&mut self) -> Result<JsonVal, ()> {
        self.skip_ws();
        let val = self.parse_value(0)?;
        self.skip_ws();
        if self.pos != self.src.len() {
            return Err(());
        }
        Ok(val)
    }

    fn parse_value(&mut self, depth: usize) -> Result<JsonVal, ()> {
        if depth > 64 {
            return Err(());
        }
        self.skip_ws();
        let b = self.peek().ok_or(())?;
        match b {
            b'{' => self.parse_object(depth + 1),
            b'[' => self.parse_array(depth + 1),
            b'"' => self.parse_string().map(JsonVal::Str),
            b't' => self.expect_lit(b"true").map(|()| JsonVal::Bool(true)),
            b'f' => self.expect_lit(b"false").map(|()| JsonVal::Bool(false)),
            b'n' => self.expect_lit(b"null").map(|()| JsonVal::Null),
            b'-' | b'0'..=b'9' => self.parse_number().map(JsonVal::Num),
            _ => Err(()),
        }
    }

    fn expect_lit(&mut self, lit: &[u8]) -> Result<(), ()> {
        if self.src.get(self.pos..self.pos + lit.len()) == Some(lit) {
            self.pos += lit.len();
            Ok(())
        } else {
            Err(())
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<JsonVal, ()> {
        self.pos += 1; // '{'
        self.skip_ws();
        let mut entries: Vec<(String, JsonVal)> = Vec::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonVal::Obj(entries));
        }
        loop {
            self.skip_ws();
            if self.peek() != Some(b'"') {
                return Err(());
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err(());
            }
            self.pos += 1;
            let val = self.parse_value(depth)?;
            if let Some(existing) = entries.iter_mut().find(|(k, _)| k == &key) {
                existing.1 = val;
            } else {
                entries.push((key, val));
            }
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonVal::Obj(entries));
                }
                _ => return Err(()),
            }
        }
    }

    fn parse_array(&mut self, depth: usize) -> Result<JsonVal, ()> {
        self.pos += 1; // '['
        self.skip_ws();
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonVal::Arr(items));
        }
        loop {
            items.push(self.parse_value(depth)?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonVal::Arr(items));
                }
                _ => return Err(()),
            }
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, ()> {
        if self.pos + 4 > self.src.len() {
            return Err(());
        }
        let s = std::str::from_utf8(&self.src[self.pos..self.pos + 4]).map_err(|_| ())?;
        let val = u16::from_str_radix(s, 16).map_err(|_| ())?;
        self.pos += 4;
        Ok(val)
    }

    fn parse_string(&mut self) -> Result<String, ()> {
        self.pos += 1; // '"'
        let mut out = String::new();
        while self.pos < self.src.len() {
            let b = self.src[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b < 0x20 {
                return Err(());
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = *self.src.get(self.pos).ok_or(())?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{08}'),
                    b'f' => out.push('\u{0C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            // High surrogate must be followed by \uXXXX low surrogate
                            if self.src.get(self.pos..self.pos + 2) != Some(b"\\u") {
                                return Err(());
                            }
                            self.pos += 2;
                            let low = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return Err(());
                            }
                            let cp = 0x10000
                                + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                            out.push(char::from_u32(cp).ok_or(())?);
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            return Err(());
                        } else {
                            out.push(char::from_u32(code as u32).ok_or(())?);
                        }
                    }
                    _ => return Err(()),
                }
            } else {
                // Copy UTF-8 chunk up to next quote, backslash, or control byte
                let start = self.pos;
                while self.pos < self.src.len() {
                    let c = self.src[self.pos];
                    if c == b'"' || c == b'\\' || c < 0x20 {
                        break;
                    }
                    self.pos += 1;
                }
                let s = std::str::from_utf8(&self.src[start..self.pos]).map_err(|_| ())?;
                out.push_str(s);
            }
        }
        Err(())
    }

    fn parse_number(&mut self) -> Result<f64, ()> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err(()),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        let s = std::str::from_utf8(&self.src[start..self.pos]).map_err(|_| ())?;
        s.parse::<f64>().map_err(|_| ())
    }
}

fn expect_obj<'a>(v: &'a JsonVal, path: &str) -> Result<&'a [(String, JsonVal)], SchemaError> {
    match v {
        JsonVal::Obj(entries) => Ok(entries),
        _ => Err(SchemaError::new("not-an-object", path, "")),
    }
}

fn get_field<'a>(obj: &'a [(String, JsonVal)], name: &str) -> Option<&'a JsonVal> {
    obj.iter().find(|(k, _)| k == name).map(|(_, v)| v)
}

fn require_field<'a>(
    obj: &'a [(String, JsonVal)],
    name: &str,
    path: &str,
) -> Result<&'a JsonVal, SchemaError> {
    get_field(obj, name)
        .ok_or_else(|| SchemaError::new("missing-field", format!("{path}.{name}"), ""))
}

fn reject_unknown_fields(
    obj: &[(String, JsonVal)],
    allowed: &[&str],
    has_kind: bool,
    path: &str,
) -> Result<(), SchemaError> {
    for (key, _) in obj {
        if !(allowed.contains(&key.as_str()) || (has_kind && key == "kind")) {
            return Err(SchemaError::new(
                "unknown-field",
                format!("{path}.{key}"),
                "",
            ));
        }
    }
    Ok(())
}

fn decode_num(v: &JsonVal, path: &str) -> Result<f64, SchemaError> {
    match v {
        JsonVal::Str(s) if s == "-0" => Ok(-0.0),
        JsonVal::Num(n) => {
            if !n.is_finite() {
                return Err(SchemaError::new("non-finite-number", path, ""));
            }
            Ok(*n)
        }
        other => Err(SchemaError::new(
            "not-a-number",
            path,
            format!("\"got\":{}", json_quote(other.js_typeof())),
        )),
    }
}

fn decode_int_i32(v: &JsonVal, min: i32, path: &str) -> Result<i32, SchemaError> {
    match v {
        JsonVal::Num(n)
            if n.is_finite()
                && n.fract() == 0.0
                && *n >= (min as f64)
                && *n <= (i32::MAX as f64) =>
        {
            Ok(*n as i32)
        }
        _ => Err(SchemaError::new(
            "not-an-index",
            path,
            format!("\"min\":{min}"),
        )),
    }
}

fn decode_idx(v: &JsonVal, path: &str) -> Result<usize, SchemaError> {
    match v {
        JsonVal::Num(n)
            if n.is_finite()
                && n.fract() == 0.0
                && *n >= 0.0
                && *n <= 9_007_199_254_740_991.0 =>
        {
            Ok(*n as usize)
        }
        _ => Err(SchemaError::new("not-an-index", path, "\"min\":0")),
    }
}

fn decode_bool(v: &JsonVal, path: &str) -> Result<bool, SchemaError> {
    match v {
        JsonVal::Bool(b) => Ok(*b),
        _ => Err(SchemaError::new("not-a-boolean", path, "")),
    }
}

fn decode_str(v: &JsonVal, path: &str) -> Result<String, SchemaError> {
    match v {
        JsonVal::Str(s) => Ok(s.clone()),
        _ => Err(SchemaError::new("not-a-string", path, "")),
    }
}

fn decode_dir_lit(v: &JsonVal, path: &str) -> Result<i8, SchemaError> {
    match v {
        JsonVal::Num(n) if *n == 1.0 => Ok(1),
        JsonVal::Num(n) if *n == -1.0 => Ok(-1),
        _ => Err(SchemaError::new("bad-literal", path, "\"allowed\":[1,-1]")),
    }
}

fn expect_arr<'a>(v: &'a JsonVal, path: &str) -> Result<&'a [JsonVal], SchemaError> {
    match v {
        JsonVal::Arr(items) => Ok(items),
        _ => Err(SchemaError::new("not-an-array", path, "")),
    }
}

fn decode_p2(v: &JsonVal, path: &str) -> Result<P2, SchemaError> {
    let items = match v {
        JsonVal::Arr(items) if items.len() == 2 => items,
        _ => {
            return Err(SchemaError::new(
                "bad-tuple-length",
                path,
                "\"expected\":2",
            ))
        }
    };
    Ok([
        decode_num(&items[0], &format!("{path}[0]"))?,
        decode_num(&items[1], &format!("{path}[1]"))?,
    ])
}

fn decode_p3(v: &JsonVal, path: &str) -> Result<P3, SchemaError> {
    let items = match v {
        JsonVal::Arr(items) if items.len() == 3 => items,
        _ => {
            return Err(SchemaError::new(
                "bad-tuple-length",
                path,
                "\"expected\":3",
            ))
        }
    };
    Ok([
        decode_num(&items[0], &format!("{path}[0]"))?,
        decode_num(&items[1], &format!("{path}[1]"))?,
        decode_num(&items[2], &format!("{path}[2]"))?,
    ])
}

fn decode_num_list(v: &JsonVal, path: &str) -> Result<Vec<f64>, SchemaError> {
    let items = expect_arr(v, path)?;
    let mut out = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        out.push(decode_num(item, &format!("{path}[{i}]"))?);
    }
    Ok(out)
}

fn decode_idx_list(v: &JsonVal, path: &str) -> Result<Vec<usize>, SchemaError> {
    let items = expect_arr(v, path)?;
    let mut out = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        out.push(decode_idx(item, &format!("{path}[{i}]"))?);
    }
    Ok(out)
}

fn decode_frame(v: &JsonVal, path: &str) -> Result<Frame, SchemaError> {
    let obj = expect_obj(v, path)?;
    let o = decode_p3(require_field(obj, "o", path)?, &format!("{path}.o"))?;
    let x = decode_p3(require_field(obj, "x", path)?, &format!("{path}.x"))?;
    let y = decode_p3(require_field(obj, "y", path)?, &format!("{path}.y"))?;
    let z = decode_p3(require_field(obj, "z", path)?, &format!("{path}.z"))?;
    reject_unknown_fields(obj, &["o", "x", "y", "z"], false, path)?;
    Ok(Frame { o, x, y, z })
}

fn decode_nurbs_curve(v: &JsonVal, path: &str) -> Result<NurbsCurve, SchemaError> {
    let obj = expect_obj(v, path)?;
    let degree = decode_idx(require_field(obj, "degree", path)?, &format!("{path}.degree"))?;
    let pts_arr = expect_arr(
        require_field(obj, "points", path)?,
        &format!("{path}.points"),
    )?;
    let mut points = Vec::with_capacity(pts_arr.len());
    for (i, p) in pts_arr.iter().enumerate() {
        points.push(decode_p3(p, &format!("{path}.points[{i}]"))?);
    }
    let weights = match get_field(obj, "weights") {
        Some(w) => Some(decode_num_list(w, &format!("{path}.weights"))?),
        None => None,
    };
    let knots = decode_num_list(require_field(obj, "knots", path)?, &format!("{path}.knots"))?;
    reject_unknown_fields(obj, &["degree", "points", "weights", "knots"], false, path)?;
    Ok(NurbsCurve {
        degree,
        points,
        weights,
        knots,
    })
}

fn decode_nurbs_surface(v: &JsonVal, path: &str) -> Result<NurbsSurface, SchemaError> {
    let obj = expect_obj(v, path)?;
    let degree_u = decode_idx(
        require_field(obj, "degreeU", path)?,
        &format!("{path}.degreeU"),
    )?;
    let degree_v = decode_idx(
        require_field(obj, "degreeV", path)?,
        &format!("{path}.degreeV"),
    )?;
    let rows = expect_arr(
        require_field(obj, "points", path)?,
        &format!("{path}.points"),
    )?;
    let nu = rows.len();
    let mut nv = 0usize;
    let mut points: Vec<P3> = Vec::new();
    let mut ragged_points = false;
    for (i, row_val) in rows.iter().enumerate() {
        let row = expect_arr(row_val, &format!("{path}.points[{i}]"))?;
        if i == 0 {
            nv = row.len();
        } else if row.len() != nv {
            ragged_points = true;
        }
        for (j, p) in row.iter().enumerate() {
            points.push(decode_p3(p, &format!("{path}.points[{i}][{j}]"))?);
        }
    }
    if ragged_points && points.len() == nu.saturating_mul(nv) {
        // Ensure check_surface catches ragged row grids as invalid-structure.
        points.pop();
    }

    let weights = match get_field(obj, "weights") {
        Some(w_val) => {
            let w_rows = expect_arr(w_val, &format!("{path}.weights"))?;
            let mut ws = Vec::new();
            let mut ragged_weights = w_rows.len() != nu;
            for (i, row_val) in w_rows.iter().enumerate() {
                let row = expect_arr(row_val, &format!("{path}.weights[{i}]"))?;
                if row.len() != nv {
                    ragged_weights = true;
                }
                for (j, w) in row.iter().enumerate() {
                    ws.push(decode_num(w, &format!("{path}.weights[{i}][{j}]"))?);
                }
            }
            if ragged_weights && ws.len() == nu.saturating_mul(nv) {
                ws.pop();
            }
            Some(ws)
        }
        None => None,
    };

    let knots_u = decode_num_list(
        require_field(obj, "knotsU", path)?,
        &format!("{path}.knotsU"),
    )?;
    let knots_v = decode_num_list(
        require_field(obj, "knotsV", path)?,
        &format!("{path}.knotsV"),
    )?;
    reject_unknown_fields(
        obj,
        &["degreeU", "degreeV", "points", "weights", "knotsU", "knotsV"],
        false,
        path,
    )?;

    Ok(NurbsSurface {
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

fn unknown_kind_err(
    reason: &'static str,
    path: &str,
    tag: Option<&JsonVal>,
    known: &[&str],
) -> SchemaError {
    let kind_str = match tag {
        Some(JsonVal::Str(s)) => s.as_str(),
        Some(other) => other.js_typeof(),
        None => "undefined",
    };
    let known_json: String = known
        .iter()
        .map(|k| json_quote(k))
        .collect::<Vec<_>>()
        .join(",");
    SchemaError::new(
        reason,
        format!("{path}.kind"),
        format!("\"kind\":{},\"known\":[{known_json}]", json_quote(kind_str)),
    )
}

fn decode_curve(v: &JsonVal, path: &str) -> Result<Curve, SchemaError> {
    let obj = expect_obj(v, path)?;
    let tag = get_field(obj, "kind");
    let kind = match tag {
        Some(JsonVal::Str(s)) => s.as_str(),
        _ => {
            return Err(unknown_kind_err(
                "unknown-curve-kind",
                path,
                tag,
                &["line", "circle", "ellipse", "nurbs"],
            ))
        }
    };
    match kind {
        "line" => {
            let o = decode_p3(require_field(obj, "o", path)?, &format!("{path}.o"))?;
            let d = decode_p3(require_field(obj, "d", path)?, &format!("{path}.d"))?;
            reject_unknown_fields(obj, &["o", "d"], true, path)?;
            Ok(Curve::Line { o, d })
        }
        "circle" => {
            let frame = decode_frame(require_field(obj, "frame", path)?, &format!("{path}.frame"))?;
            let radius = decode_num(require_field(obj, "radius", path)?, &format!("{path}.radius"))?;
            reject_unknown_fields(obj, &["frame", "radius"], true, path)?;
            Ok(Curve::Circle { frame, radius })
        }
        "ellipse" => {
            let frame = decode_frame(require_field(obj, "frame", path)?, &format!("{path}.frame"))?;
            let a = decode_num(require_field(obj, "a", path)?, &format!("{path}.a"))?;
            let b = decode_num(require_field(obj, "b", path)?, &format!("{path}.b"))?;
            reject_unknown_fields(obj, &["frame", "a", "b"], true, path)?;
            Ok(Curve::Ellipse { frame, a, b })
        }
        "nurbs" => {
            let curve = decode_nurbs_curve(
                require_field(obj, "curve", path)?,
                &format!("{path}.curve"),
            )?;
            reject_unknown_fields(obj, &["curve"], true, path)?;
            Ok(Curve::Nurbs(curve))
        }
        _ => Err(unknown_kind_err(
            "unknown-curve-kind",
            path,
            tag,
            &["line", "circle", "ellipse", "nurbs"],
        )),
    }
}

fn decode_surface(v: &JsonVal, path: &str) -> Result<Surface, SchemaError> {
    let obj = expect_obj(v, path)?;
    let tag = get_field(obj, "kind");
    let kind = match tag {
        Some(JsonVal::Str(s)) => s.as_str(),
        _ => {
            return Err(unknown_kind_err(
                "unknown-surface-kind",
                path,
                tag,
                &["plane", "cylinder", "sphere", "cone", "torus", "nurbs"],
            ))
        }
    };
    match kind {
        "plane" => {
            let frame = decode_frame(require_field(obj, "frame", path)?, &format!("{path}.frame"))?;
            reject_unknown_fields(obj, &["frame"], true, path)?;
            Ok(Surface::Plane { frame })
        }
        "cylinder" => {
            let frame = decode_frame(require_field(obj, "frame", path)?, &format!("{path}.frame"))?;
            let radius = decode_num(require_field(obj, "radius", path)?, &format!("{path}.radius"))?;
            reject_unknown_fields(obj, &["frame", "radius"], true, path)?;
            Ok(Surface::Cylinder { frame, radius })
        }
        "sphere" => {
            let frame = decode_frame(require_field(obj, "frame", path)?, &format!("{path}.frame"))?;
            let radius = decode_num(require_field(obj, "radius", path)?, &format!("{path}.radius"))?;
            reject_unknown_fields(obj, &["frame", "radius"], true, path)?;
            Ok(Surface::Sphere { frame, radius })
        }
        "cone" => {
            let frame = decode_frame(require_field(obj, "frame", path)?, &format!("{path}.frame"))?;
            let radius = decode_num(require_field(obj, "radius", path)?, &format!("{path}.radius"))?;
            let half_angle = decode_num(
                require_field(obj, "halfAngle", path)?,
                &format!("{path}.halfAngle"),
            )?;
            reject_unknown_fields(obj, &["frame", "radius", "halfAngle"], true, path)?;
            Ok(Surface::Cone {
                frame,
                radius,
                half_angle,
            })
        }
        "torus" => {
            let frame = decode_frame(require_field(obj, "frame", path)?, &format!("{path}.frame"))?;
            let major = decode_num(require_field(obj, "major", path)?, &format!("{path}.major"))?;
            let minor = decode_num(require_field(obj, "minor", path)?, &format!("{path}.minor"))?;
            reject_unknown_fields(obj, &["frame", "major", "minor"], true, path)?;
            Ok(Surface::Torus {
                frame,
                major,
                minor,
            })
        }
        "nurbs" => {
            let surface = decode_nurbs_surface(
                require_field(obj, "surface", path)?,
                &format!("{path}.surface"),
            )?;
            reject_unknown_fields(obj, &["surface"], true, path)?;
            Ok(Surface::Nurbs(surface))
        }
        _ => Err(unknown_kind_err(
            "unknown-surface-kind",
            path,
            tag,
            &["plane", "cylinder", "sphere", "cone", "torus", "nurbs"],
        )),
    }
}

fn decode_pcurve(v: &JsonVal, path: &str) -> Result<PCurve, SchemaError> {
    let obj = expect_obj(v, path)?;
    let tag = get_field(obj, "kind");
    let kind = match tag {
        Some(JsonVal::Str(s)) => s.as_str(),
        _ => {
            return Err(unknown_kind_err(
                "unknown-pcurve-kind",
                path,
                tag,
                &["line", "circle", "nurbs"],
            ))
        }
    };
    match kind {
        "line" => {
            let o = decode_p2(require_field(obj, "o", path)?, &format!("{path}.o"))?;
            let d = decode_p2(require_field(obj, "d", path)?, &format!("{path}.d"))?;
            reject_unknown_fields(obj, &["o", "d"], true, path)?;
            Ok(PCurve::Line { o, d })
        }
        "circle" => {
            let c = decode_p2(require_field(obj, "c", path)?, &format!("{path}.c"))?;
            let r = decode_num(require_field(obj, "r", path)?, &format!("{path}.r"))?;
            let phase = decode_num(require_field(obj, "phase", path)?, &format!("{path}.phase"))?;
            let dir = decode_dir_lit(require_field(obj, "dir", path)?, &format!("{path}.dir"))?;
            reject_unknown_fields(obj, &["c", "r", "phase", "dir"], true, path)?;
            Ok(PCurve::Circle { c, r, phase, dir })
        }
        "nurbs" => {
            let curve = decode_nurbs_curve(
                require_field(obj, "curve", path)?,
                &format!("{path}.curve"),
            )?;
            reject_unknown_fields(obj, &["curve"], true, path)?;
            Ok(PCurve::Nurbs(curve))
        }
        _ => Err(unknown_kind_err(
            "unknown-pcurve-kind",
            path,
            tag,
            &["line", "circle", "nurbs"],
        )),
    }
}

fn decode_shape_obj(v: &JsonVal, path: &str) -> Result<BrepShape, SchemaError> {
    let obj = expect_obj(v, path)?;
    let tol = decode_num(require_field(obj, "tol", path)?, &format!("{path}.tol"))?;
    let max_tol = decode_num(
        require_field(obj, "maxTol", path)?,
        &format!("{path}.maxTol"),
    )?;

    let v_arr = expect_arr(
        require_field(obj, "vertices", path)?,
        &format!("{path}.vertices"),
    )?;
    let mut vertices = Vec::with_capacity(v_arr.len());
    for (i, item) in v_arr.iter().enumerate() {
        let vp = format!("{path}.vertices[{i}]");
        let vo = expect_obj(item, &vp)?;
        let p = decode_p3(require_field(vo, "p", &vp)?, &format!("{vp}.p"))?;
        let vtol = decode_num(require_field(vo, "tol", &vp)?, &format!("{vp}.tol"))?;
        reject_unknown_fields(vo, &["p", "tol"], false, &vp)?;
        vertices.push(Vertex { p, tol: vtol });
    }

    let c_arr = expect_arr(
        require_field(obj, "curves", path)?,
        &format!("{path}.curves"),
    )?;
    let mut curves = Vec::with_capacity(c_arr.len());
    for (i, item) in c_arr.iter().enumerate() {
        curves.push(decode_curve(item, &format!("{path}.curves[{i}]"))?);
    }

    let s_arr = expect_arr(
        require_field(obj, "surfaces", path)?,
        &format!("{path}.surfaces"),
    )?;
    let mut surfaces = Vec::with_capacity(s_arr.len());
    for (i, item) in s_arr.iter().enumerate() {
        surfaces.push(decode_surface(item, &format!("{path}.surfaces[{i}]"))?);
    }

    let e_arr = expect_arr(require_field(obj, "edges", path)?, &format!("{path}.edges"))?;
    let mut edges = Vec::with_capacity(e_arr.len());
    for (i, item) in e_arr.iter().enumerate() {
        let ep = format!("{path}.edges[{i}]");
        let eo = expect_obj(item, &ep)?;
        let curve = decode_int_i32(require_field(eo, "curve", &ep)?, -1, &format!("{ep}.curve"))?;
        let t0 = decode_num(require_field(eo, "t0", &ep)?, &format!("{ep}.t0"))?;
        let t1 = decode_num(require_field(eo, "t1", &ep)?, &format!("{ep}.t1"))?;
        let v0 = decode_idx(require_field(eo, "v0", &ep)?, &format!("{ep}.v0"))?;
        let v1 = decode_idx(require_field(eo, "v1", &ep)?, &format!("{ep}.v1"))?;
        let etol = decode_num(require_field(eo, "tol", &ep)?, &format!("{ep}.tol"))?;
        reject_unknown_fields(eo, &["curve", "t0", "t1", "v0", "v1", "tol"], false, &ep)?;
        edges.push(Edge {
            curve,
            t0,
            t1,
            v0,
            v1,
            tol: etol,
        });
    }

    let co_arr = expect_arr(
        require_field(obj, "coedges", path)?,
        &format!("{path}.coedges"),
    )?;
    let mut coedges = Vec::with_capacity(co_arr.len());
    for (i, item) in co_arr.iter().enumerate() {
        let cp = format!("{path}.coedges[{i}]");
        let co = expect_obj(item, &cp)?;
        let edge = decode_idx(require_field(co, "edge", &cp)?, &format!("{cp}.edge"))?;
        let reversed = decode_bool(
            require_field(co, "reversed", &cp)?,
            &format!("{cp}.reversed"),
        )?;
        let pcurve = decode_pcurve(
            require_field(co, "pcurve", &cp)?,
            &format!("{cp}.pcurve"),
        )?;
        reject_unknown_fields(co, &["edge", "reversed", "pcurve"], false, &cp)?;
        coedges.push(Coedge {
            edge,
            reversed,
            pcurve,
        });
    }

    let l_arr = expect_arr(require_field(obj, "loops", path)?, &format!("{path}.loops"))?;
    let mut loops = Vec::with_capacity(l_arr.len());
    for (i, item) in l_arr.iter().enumerate() {
        let lp = format!("{path}.loops[{i}]");
        let lo = expect_obj(item, &lp)?;
        let lco = decode_idx_list(
            require_field(lo, "coedges", &lp)?,
            &format!("{lp}.coedges"),
        )?;
        let outer = decode_bool(require_field(lo, "outer", &lp)?, &format!("{lp}.outer"))?;
        reject_unknown_fields(lo, &["coedges", "outer"], false, &lp)?;
        loops.push(Loop {
            coedges: lco,
            outer,
        });
    }

    let f_arr = expect_arr(require_field(obj, "faces", path)?, &format!("{path}.faces"))?;
    let mut faces = Vec::with_capacity(f_arr.len());
    for (i, item) in f_arr.iter().enumerate() {
        let fp = format!("{path}.faces[{i}]");
        let fo = expect_obj(item, &fp)?;
        let surface = decode_idx(require_field(fo, "surface", &fp)?, &format!("{fp}.surface"))?;
        let floops = decode_idx_list(require_field(fo, "loops", &fp)?, &format!("{fp}.loops"))?;
        let reversed = decode_bool(
            require_field(fo, "reversed", &fp)?,
            &format!("{fp}.reversed"),
        )?;
        let label = decode_str(require_field(fo, "label", &fp)?, &format!("{fp}.label"))?;
        let role = decode_str(require_field(fo, "role", &fp)?, &format!("{fp}.role"))?;
        reject_unknown_fields(
            fo,
            &["surface", "loops", "reversed", "label", "role"],
            false,
            &fp,
        )?;
        faces.push(Face {
            surface,
            loops: floops,
            reversed,
            label,
            role,
        });
    }

    let sh_arr = expect_arr(
        require_field(obj, "shells", path)?,
        &format!("{path}.shells"),
    )?;
    let mut shells = Vec::with_capacity(sh_arr.len());
    for (i, item) in sh_arr.iter().enumerate() {
        let sp = format!("{path}.shells[{i}]");
        let so = expect_obj(item, &sp)?;
        let sfaces = decode_idx_list(require_field(so, "faces", &sp)?, &format!("{sp}.faces"))?;
        reject_unknown_fields(so, &["faces"], false, &sp)?;
        shells.push(Shell { faces: sfaces });
    }

    reject_unknown_fields(
        obj,
        &[
            "tol", "maxTol", "vertices", "curves", "surfaces", "edges", "coedges", "loops",
            "faces", "shells",
        ],
        false,
        path,
    )?;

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

/// Strictly deserialize a canonical `forgeax-brep` v1 JSON document matching `src/brep/serialize.ts`.
pub fn deserialize_shape_json(json: &str) -> Result<BrepShape, BevelError> {
    let doc = JsonParser::new(json)
        .parse_root()
        .map_err(|()| SchemaError::new("invalid-json", "$", "").into_bevel_error())?;

    let decoded = (|| -> Result<BrepShape, SchemaError> {
        let head = expect_obj(&doc, "$")?;
        match get_field(head, "format") {
            Some(JsonVal::Str(s)) if s == BREP_JSON_FORMAT => {}
            other => {
                let got = other.map_or_else(|| "undefined".to_string(), JsonVal::js_to_string);
                return Err(SchemaError::new(
                    "unknown-format",
                    "$.format",
                    format!("\"got\":{}", json_quote(&got)),
                ));
            }
        }
        match get_field(head, "version") {
            Some(JsonVal::Num(n)) if *n == (BREP_JSON_VERSION as f64) => {}
            other => {
                let got = other.map_or_else(|| "undefined".to_string(), JsonVal::js_to_string);
                return Err(SchemaError::new(
                    "unsupported-version",
                    "$.version",
                    format!(
                        "\"got\":{},\"supported\":{BREP_JSON_VERSION}",
                        json_quote(&got)
                    ),
                ));
            }
        }
        reject_unknown_fields(head, &["format", "version", "shape"], false, "$")?;
        let shape_val = match get_field(head, "shape") {
            Some(v) => v,
            None => return Err(SchemaError::new("not-an-object", "$.shape", "")),
        };
        decode_shape_obj(shape_val, "$.shape")
    })()
    .map_err(SchemaError::into_bevel_error)?;

    if let Some(bad) = structure_error(&decoded) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a structurally valid Shape",
            Some(&format!(
                "\"reason\":\"invalid-structure\",\"cause\":{}",
                bad.detail_json
            )),
        );
    }

    Ok(decoded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::surfaces::make_frame;
    use crate::brep::types::DEGENERATE_CURVE;
    use std::f64::consts::FRAC_1_SQRT_2;

    fn rich_shape() -> BrepShape {
        let f = make_frame([0.0, -0.0, 1.0 / 3.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let s2 = FRAC_1_SQRT_2;
        let nc = NurbsCurve {
            degree: 2,
            points: vec![[1.0, 0.0, 0.0], [1.0, 1.0, 0.0], [0.0, 1.0, 0.0]],
            weights: Some(vec![1.0, s2, 1.0]),
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let pc_nurbs = NurbsCurve {
            degree: 1,
            points: vec![[0.0, 0.0, 0.0], [1.0, 1.0, 0.0]],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };
        let ns = NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points: vec![
                [1.0, 0.0, 0.0],
                [1.0, 0.0, 1.0],
                [1.0, 1.0, 0.0],
                [1.0, 1.0, 1.0],
                [0.0, 1.0, 0.0],
                [0.0, 1.0, 1.0],
            ],
            weights: Some(vec![1.0, 1.0, s2, s2, 1.0, 1.0]),
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };

        BrepShape {
            tol: 1e-6 / 3.0,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: [-0.0, 1.0 / 3.0, f64::from_bits(1)], tol: 1e-6 },
                Vertex { p: [1.0, 0.0, 0.0], tol: 1e-6 },
            ],
            curves: vec![
                Curve::Line { o: [0.0, 0.0, 0.0], d: [1.0, 0.0, 0.0] },
                Curve::Circle { frame: f, radius: 1.5 },
                Curve::Ellipse { frame: f, a: 2.0, b: 1.0 },
                Curve::Nurbs(nc),
            ],
            surfaces: vec![
                Surface::Plane { frame: f },
                Surface::Cylinder { frame: f, radius: 1.5 },
                Surface::Sphere { frame: f, radius: 2.0 },
                Surface::Cone { frame: f, radius: 1.0, half_angle: 0.25 },
                Surface::Torus { frame: f, major: 3.0, minor: 0.5 },
                Surface::Nurbs(ns),
            ],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: 1.0, v0: 0, v1: 1, tol: 1e-6 },
                Edge { curve: DEGENERATE_CURVE, t0: 0.0, t1: 1.0, v0: 0, v1: 0, tol: 1e-6 },
                Edge { curve: 3, t0: 0.0, t1: 1.0, v0: 0, v1: 1, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [0.0, -0.0], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: true, pcurve: PCurve::Circle { c: [0.0, 0.0], r: 1.0, phase: 0.0, dir: -1 } },
                Coedge { edge: 2, reversed: false, pcurve: PCurve::Nurbs(pc_nurbs) },
            ],
            loops: vec![
                Loop { coedges: vec![0, 1], outer: true },
                Loop { coedges: vec![2], outer: false },
            ],
            faces: vec![Face {
                surface: 5,
                loops: vec![0, 1],
                reversed: true,
                label: "cap \"top\"\nline".to_string(),
                role: "cap".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    #[test]
    fn fxbr_v1_round_trip_preserves_all_kinds_negative_zero_subnormals_and_alignment() {
        let shape = rich_shape();
        let bytes = encode_fxbr(&shape);
        assert_eq!(&bytes[0..4], b"FXBR");
        assert_eq!(u16::from_le_bytes([bytes[4], bytes[5]]), FXBR_VERSION);
        assert_eq!(bytes.len() % 8, 0);

        let back = decode_fxbr(&bytes).expect("decode FXBR");
        assert_eq!(back, shape);
        assert_eq!(back.vertices[0].p[0].to_bits(), (-0.0_f64).to_bits());
        assert_eq!(back.vertices[0].p[2].to_bits(), 1u64); // Number.MIN_VALUE
        assert_eq!(encode_fxbr(&back), bytes);

        // Corrupted magic, truncated buffer, and trailing bytes are rejected cleanly
        let mut bad_magic = bytes.clone();
        bad_magic[0] = b'X';
        assert!(decode_fxbr(&bad_magic).is_err());

        let truncated = &bytes[..bytes.len() - 4];
        assert!(decode_fxbr(truncated).is_err());

        let mut trailing = bytes.clone();
        trailing.extend_from_slice(&[0u8; 8]);
        assert!(decode_fxbr(&trailing).is_err());
    }

    #[test]
    fn canonical_json_round_trip_preserves_negative_zero_min_value_and_is_key_order_independent() {
        let shape = rich_shape();
        let json = try_serialize_shape_json(&shape).expect("serialize json");
        assert_eq!(json, serialize_shape_json(&shape));
        assert!(json.starts_with("{\"format\":\"forgeax-brep\",\"version\":1,\"shape\":{\"tol\":"));
        assert!(json.contains("\"-0\""));
        assert!(json.contains("5e-324"));

        let back = deserialize_shape_json(&json).expect("deserialize json");
        assert_eq!(back, shape);
        assert_eq!(back.vertices[0].p[0].to_bits(), (-0.0_f64).to_bits());
        assert_eq!(back.vertices[0].p[2].to_bits(), 1u64);
        assert_eq!(serialize_shape_json(&back), json);

        // ECMA-262 float formatting edge cases
        let mut s = String::new();
        push_brep_json_num(&mut s, 1e-6, "$").unwrap();
        assert_eq!(s, "0.000001");
        s.clear();
        push_brep_json_num(&mut s, 1e-7, "$").unwrap();
        assert_eq!(s, "1e-7");
        s.clear();
        push_brep_json_num(&mut s, 1e20, "$").unwrap();
        assert_eq!(s, "100000000000000000000");
        s.clear();
        push_brep_json_num(&mut s, 1e21, "$").unwrap();
        assert_eq!(s, "1e+21");
        s.clear();
        push_brep_json_num(&mut s, -0.0, "$").unwrap();
        assert_eq!(s, "\"-0\"");
    }

    #[test]
    fn canonical_json_rejects_malformed_documents_with_exact_reason_and_path() {
        let shape = rich_shape();
        let json = serialize_shape_json(&shape);

        let err = deserialize_shape_json("{nope").unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));
        assert!(err.detail_json.contains("\"reason\":\"invalid-json\""));
        assert!(err.detail_json.contains("\"path\":\"$\""));

        let err = deserialize_shape_json("[]").unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"not-an-object\""));

        let bad_fmt = json.replacen("\"forgeax-brep\"", "\"other\"", 1);
        let err = deserialize_shape_json(&bad_fmt).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"unknown-format\""));
        assert!(err.detail_json.contains("\"path\":\"$.format\""));

        let bad_ver = json.replacen("\"version\":1", "\"version\":2", 1);
        let err = deserialize_shape_json(&bad_ver).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"unsupported-version\""));
        assert!(err.detail_json.contains("\"path\":\"$.version\""));

        let bad_surf = json.replacen("\"kind\":\"plane\"", "\"kind\":\"nurbs-blob\"", 1);
        let err = deserialize_shape_json(&bad_surf).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"unknown-surface-kind\""));
        assert!(err.detail_json.contains("\"path\":\"$.shape.surfaces[0].kind\""));
        assert!(err.detail_json.contains("\"kind\":\"nurbs-blob\""));

        let bad_curve = json.replacen("\"kind\":\"ellipse\"", "\"kind\":\"helix\"", 1);
        let err = deserialize_shape_json(&bad_curve).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"unknown-curve-kind\""));
        assert!(err.detail_json.contains("\"path\":\"$.shape.curves[2].kind\""));

        let bad_dir = json.replacen("\"dir\":-1", "\"dir\":0", 1);
        let err = deserialize_shape_json(&bad_dir).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"bad-literal\""));
        assert!(err.detail_json.contains("\"allowed\":[1,-1]"));

        let extra_field = json.replacen("\"role\":\"cap\"", "\"role\":\"cap\",\"colour\":\"red\"", 1);
        let err = deserialize_shape_json(&extra_field).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"unknown-field\""));
        assert!(err.detail_json.contains("\"path\":\"$.shape.faces[0].colour\""));

        let bad_struct = json.replacen("\"surface\":5", "\"surface\":999", 1);
        let err = deserialize_shape_json(&bad_struct).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"invalid-structure\""));
        assert!(err.detail_json.contains("\"brep\":\"brep-index-range\""));

        // Non-finite number rejected by try_serialize_shape_json
        let mut nan_shape = shape.clone();
        nan_shape.tol = f64::NAN;
        let err = try_serialize_shape_json(&nan_shape).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"non-finite-number\""));
        assert!(err.detail_json.contains("\"path\":\"$.tol\""));

        // Shuffled key order & unicode escape round-trip to canonical JSON
        let shuffled = r#"{
            "shape": {
                "shells": [{"faces": [0]}],
                "faces": [{"role": "cap", "label": "a\u0020b", "reversed": false, "loops": [0], "surface": 0}],
                "loops": [{"outer": true, "coedges": [0]}],
                "coedges": [{"pcurve": {"d": [1, 0], "o": ["-0", 0], "kind": "line"}, "reversed": false, "edge": 0}],
                "edges": [{"tol": 1e-6, "v1": 0, "v0": 0, "t1": 1, "t0": 0, "curve": 0}],
                "surfaces": [{"frame": {"z": [0, 0, 1], "y": [0, 1, 0], "x": [1, 0, 0], "o": [0, 0, 0]}, "kind": "plane"}],
                "curves": [{"d": [1, 0, 0], "o": [0, 0, 0], "kind": "line"}],
                "vertices": [{"tol": 1e-6, "p": [0, 0, 0]}],
                "maxTol": 0.0001,
                "tol": 0.000001
            },
            "version": 1,
            "format": "forgeax-brep"
        }"#;
        let decoded = deserialize_shape_json(shuffled).expect("shuffled keys decode");
        assert_eq!(decoded.faces[0].label, "a b");
        let canonical = serialize_shape_json(&decoded);
        assert!(canonical.starts_with("{\"format\":\"forgeax-brep\",\"version\":1,\"shape\":{\"tol\":0.000001,\"maxTol\":0.0001,"));
        assert_eq!(deserialize_shape_json(&canonical).expect("re-decode"), decoded);
    }
}
