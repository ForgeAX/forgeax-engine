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

use forgeax_modeling_kernel::brep::boolean::{boolean_solids, BooleanOp};
use forgeax_modeling_kernel::brep::cdt::triangulate_rings;
use forgeax_modeling_kernel::brep::tessellate::{
    tessellate_sampled, SampledMesh, TessellateOptions, UvOptions,
};
use forgeax_modeling_kernel::brep::tessellate_trimmed::{
    triangulate_trimmed, TrimRing, TrimmedOptions,
};
use forgeax_modeling_kernel::brep::types::{BrepShape, Frame, Surface};
use forgeax_modeling_kernel::nurbs::types::NurbsSurface;
use forgeax_modeling_kernel::brep::vec::{P2, P3};
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::mesh::NONE;
use forgeax_modeling_kernel::ops::bevel_full::BevelError;
use forgeax_modeling_kernel::query::export_mesh::compact_edit_mesh_with_names;
use forgeax_modeling_kernel::uv::fxem::{encode_fxem, encode_fxem_dense, FxemNames};

use super::brep::{
    encode_handle_fxbr, read_u32_prefix, read_u64_prefix, run_counted,
    serialize_bevel_err, with_brep_shape, with_brep_shapes2,
};
use super::pack_rpc_reply;
use crate::ProtocolRuntime;

// ---- Wire Constants -----------------------------------------------------------------------

const BOOLEAN_OP_UNION: u32 = 0;
const BOOLEAN_OP_DIFFERENCE: u32 = 1;
const BOOLEAN_OP_INTERSECT: u32 = 2;

const TRIMMED_FLAG_CHORD: u32 = 1 << 0;
const TRIMMED_FLAG_MIN_ANGLE: u32 = 1 << 1;
const TRIMMED_FLAG_SPACING: u32 = 1 << 2;

const TESS_FLAG_ANGLE: u32 = 1 << 0;
const TESS_FLAG_CHORD: u32 = 1 << 1;
const TESS_FLAG_CREASE: u32 = 1 << 2;
const TESS_FLAG_UV: u32 = 1 << 3;
const TESS_FLAG_UV_GUTTER: u32 = 1 << 4;


// ---- Low-Level Memory, Error & Binary Codec Helpers ---------------------------------------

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

fn finish_shape_result(
    rt: &mut ProtocolRuntime,
    res: Result<BrepShape, BevelError>,
) -> Result<(i32, Vec<u8>), KernelError> {
    match res {
        Ok(shape) => Ok((0, encode_handle_fxbr(rt, shape))),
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


// ---- 3. CDT, Tessellation & Collider Fit --------------------------------------------------

fn run_cdt(rt: &mut ProtocolRuntime, bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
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
    match run_counted(&mut rt.brep_ops_accum, || {
        triangulate_rings(&points, &rings)
    }) {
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

fn run_triangulate_trimmed(
    rt: &mut ProtocolRuntime,
    bytes: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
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

    match run_counted(&mut rt.brep_ops_accum, || {
        triangulate_trimmed(&surface, &rings, opts)
    }) {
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
        let brep_face = sampled_mesh.owner.get(old_f as usize).copied().unwrap_or(0);
        w.push_u32(brep_face as u32);
    }
    w.finish()
}

fn run_tessellate(
    rt: &mut ProtocolRuntime,
    handle: u64,
    sampled: u32,
    bytes: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let opts = decode_tessellate_options(bytes)?;
    let res = with_brep_shape(rt, handle, |shape, accum| {
        run_counted(accum, || tessellate_sampled(shape, opts))
    })
    .ok_or_else(KernelError::invalid_handle)?;
    match res {
        Ok(sm) => Ok((0, encode_tessellate_output(sm, sampled != 0))),
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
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
        .map(|&old_f| sampled_mesh.owner.get(old_f as usize).copied().unwrap_or(0))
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

fn run_tessellate_to_mesh(
    rt: &mut ProtocolRuntime,
    shape_handle: u64,
    bytes: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let opts = decode_tessellate_options(bytes)?;
    let res = with_brep_shape(rt, shape_handle, |shape, accum| {
        run_counted(accum, || tessellate_sampled(shape, opts))
    })
    .ok_or_else(KernelError::invalid_handle)?;
    match res {
        Ok(sm) => {
            let (mesh, samples, owner) = dense_sampled_mesh(sm);
            let names = FxemNames::from_mesh(&mesh);
            let mesh_handle = rt.meshes.insert(mesh).0;
            Ok((
                0,
                encode_tessellate_mesh_blob(mesh_handle, &names, &samples, &owner),
            ))
        }
        Err(be) => Ok((1, serialize_bevel_err(&be))),
    }
}

// ---- Unit Tests ---------------------------------------------------------------------------

// ---- Protocol RPC Dispatcher --------------------------------------------------------------

#[inline(never)]
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    sub: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    let (st, blob) = match sub {
        "boolean" => {
            let (a, rest) = read_u64_prefix(payload, "a")?;
            let (b, rest2) = read_u64_prefix(rest, "b")?;
            let (op_tag, _) = read_u32_prefix(rest2, "op_tag")?;
            let op = decode_boolean_op(op_tag)?;
            let res = with_brep_shapes2(rt, a, b, |sa, sb, accum| {
                run_counted(accum, || boolean_solids(sa, sb, op))
            })
            .ok_or_else(KernelError::invalid_handle)?;
            finish_shape_result(rt, res)?
        }
        "cdt" => run_cdt(rt, payload)?,
        "triangulate_trimmed" => run_triangulate_trimmed(rt, payload)?,
        "tessellate" => {
            let (handle, rest) = read_u64_prefix(payload, "handle")?;
            let (sampled, raw) = read_u32_prefix(rest, "sampled")?;
            run_tessellate(rt, handle, sampled, raw)?
        }
        "tessellate_to_mesh" => {
            let (shape_handle, raw) = read_u64_prefix(payload, "shape_handle")?;
            run_tessellate_to_mesh(rt, shape_handle, raw)?
        }
        _ => {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityUnavailable,
                "method",
                format!("unknown rpc.brep_op method '{sub}'"),
            ));
        }
    };
    Ok(pack_rpc_reply(st, blob))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::brep::insert_brep_shape;
    use forgeax_modeling_kernel::arena::Handle;
    use forgeax_modeling_kernel::brep::build::{
        build_box, build_cylinder, BoxOptions, CylinderOptions,
    };
    use forgeax_modeling_kernel::brep::measure::measure;
    use forgeax_modeling_kernel::brep::transform::{
        transform_shape, Placement, IDENTITY_PLACEMENT,
    };
    use forgeax_modeling_kernel::brep::validate::validate;
    use forgeax_modeling_kernel::brep::vec::PI;
    use forgeax_modeling_kernel::brep::wire::decode_fxbr;

    fn unpack_shape_envelope(blob: &[u8]) -> (u64, BrepShape) {
        let mut r = BinReader::new(blob);
        let handle = r.u64().unwrap();
        let fxbr_len = r.u32().unwrap() as usize;
        let _pad = r.u32().unwrap();
        let fxbr = r.take(fxbr_len).unwrap();
        let shape = decode_fxbr(fxbr).unwrap();
        (handle, shape)
    }

    #[test]
    fn boolean_housing_pattern_tessellate_and_collider_fit_roundtrip() {
        let mut rt = ProtocolRuntime::new();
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
        let ha = insert_brep_shape(&mut rt, bx);
        let hb = insert_brep_shape(&mut rt, cyl_placed);

        let mut bw = BinWriter::with_capacity(20);
        bw.push_u64(ha);
        bw.push_u64(hb);
        bw.push_u32(BOOLEAN_OP_DIFFERENCE);
        let b_reply = dispatch(&mut rt, "boolean", &bw.finish()).unwrap();
        assert_eq!(b_reply[0], 0);
        let (hd, diff_shape) = unpack_shape_envelope(&b_reply[1..]);
        assert!(validate(&diff_shape).ok);
        let expected_vol = 8.0 - PI * 0.09 * 1.0;
        assert!((measure(&diff_shape).unwrap().volume - expected_vol).abs() < 1e-8);

        let (tm_st, tm_blob) = run_tessellate_to_mesh(&mut rt, hd, &[]).unwrap();
        assert_eq!(tm_st, 0);
        let mesh_handle = u64::from_le_bytes(tm_blob[0..8].try_into().unwrap());
        let mesh = rt.meshes.get(Handle(mesh_handle)).unwrap();
        assert!(mesh.vertex_count() > 0 && mesh.face_count() > 0);
    }
}
