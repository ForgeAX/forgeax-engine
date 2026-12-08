//! Scalar C-ABI WASM exports for exact EditMesh triangle/face contact and self-intersection
//! (`crates/forgeax-modeling-kernel/src/ops/intersect.rs`).
//!
//! Status convention for `-> i32` exports:
//! - `0`: succeeded (`rt.last_blob` holds the little-endian binary result payload)
//! - `< 0`: kernel/FFI error (`rt.last_error_*` holds structured `KernelError`)

use std::collections::HashSet;

use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::mesh::geom::Vec3;
use forgeax_modeling_kernel::mesh::EditMesh;
use forgeax_modeling_kernel::ops::intersect::{
    contact_pairs, corner_contact, edge_components, edge_contact, face_contacts,
    point_triangle_distance, triangle_contact_exact, Contact,
};
use forgeax_modeling_kernel::uv::fxem::decode_fxem_lenient;

use crate::kernel_status;

// ---- Wire Constants -----------------------------------------------------------------------

const FLAG_HAS_ONLY: u32 = 1 << 0;

const OP_TRIANGLE_CONTACT: u32 = 0;
const OP_CORNER_CONTACT: u32 = 1;
const OP_EDGE_CONTACT: u32 = 2;
const OP_POINT_TRIANGLE_DISTANCE: u32 = 3;

const CONTACT_NONE: u8 = 0;
const CONTACT_TOUCH: u8 = 1;
const CONTACT_CROSS: u8 = 2;

const TRI_CONTACT_RECORD_BYTES: usize = 19 * 8;
const POINT_TRI_RECORD_BYTES: usize = 12 * 8;

// ---- Low-Level Memory & Binary Codec Helpers ----------------------------------------------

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

#[inline]
fn contact_to_u8(contact: Contact) -> u8 {
    match contact {
        Contact::None => CONTACT_NONE,
        Contact::Touch => CONTACT_TOUCH,
        Contact::Cross => CONTACT_CROSS,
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

    fn vec3(&mut self) -> Option<Vec3> {
        Some([self.f64()?, self.f64()?, self.f64()?])
    }

    fn triangle(&mut self) -> Option<[Vec3; 3]> {
        Some([self.vec3()?, self.vec3()?, self.vec3()?])
    }

    fn i32_set(&mut self, count: usize) -> Option<HashSet<i32>> {
        let byte_len = count.checked_mul(4)?;
        if self.remaining() < byte_len {
            return None;
        }
        let mut out = HashSet::with_capacity(count);
        for _ in 0..count {
            out.insert(self.i32()?);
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

    fn push_i32(&mut self, v: i32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_bits().to_le_bytes());
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

fn finish_blob(res: Result<Vec<u8>, KernelError>) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        rt.last_blob = res?;
        Ok(0)
    })
}

// ---- 1. Face Contacts ---------------------------------------------------------------------

fn encode_face_contacts_on_mesh(
    mesh: &EditMesh,
    limit: f64,
    tolerance: f64,
    only: Option<&HashSet<i32>>,
) -> Vec<u8> {
    let (contacts, total) = if limit.is_nan()
        || limit == 0.0
        || (limit.is_infinite() && limit.is_sign_negative())
    {
        face_contacts(mesh, 0, tolerance, only)
    } else if limit > 0.0 {
        let cap = if !limit.is_finite() || limit >= usize::MAX as f64 {
            usize::MAX
        } else {
            limit.trunc() as usize
        };
        face_contacts(mesh, cap, tolerance, only)
    } else {
        let (mut all, total) = face_contacts(mesh, usize::MAX, tolerance, only);
        let drop_count = (-limit.trunc()) as usize;
        let keep = all.len().saturating_sub(drop_count);
        all.truncate(keep);
        (all, total)
    };

    let mut w = BinWriter::with_capacity(8 + contacts.len() * 12);
    w.push_u32(total as u32);
    w.push_u32(contacts.len() as u32);
    for fc in &contacts {
        w.push_i32(fc.faces[0]);
        w.push_i32(fc.faces[1]);
        w.push_u32(contact_to_u8(fc.contact) as u32);
    }
    w.finish()
}

fn run_face_contacts(raw: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(raw);
    let flags = r.u32().ok_or_else(|| malformed("face_contacts"))?;
    if (flags & !FLAG_HAS_ONLY) != 0 {
        return Err(malformed("face_contacts"));
    }
    let fxem_len = r.u32().ok_or_else(|| malformed("face_contacts"))? as usize;
    let only_len = r.u32().ok_or_else(|| malformed("face_contacts"))? as usize;
    let reserved = r.u32().ok_or_else(|| malformed("face_contacts"))?;
    if reserved != 0 {
        return Err(malformed("face_contacts"));
    }
    let has_only = (flags & FLAG_HAS_ONLY) != 0;
    if !has_only && only_len != 0 {
        return Err(malformed("face_contacts"));
    }
    let limit = r.f64().ok_or_else(|| malformed("face_contacts"))?;
    let tolerance = r.f64().ok_or_else(|| malformed("face_contacts"))?;
    let only = if has_only {
        Some(r.i32_set(only_len).ok_or_else(|| malformed("face_contacts"))?)
    } else {
        None
    };
    let fxem_bytes = r.take(fxem_len).ok_or_else(|| malformed("face_contacts"))?;
    if r.remaining() != 0 {
        return Err(malformed("face_contacts"));
    }

    let mesh = decode_fxem_lenient(fxem_bytes)
        .map_err(|be| KernelError::invalid_value("fxem", be.message))?;
    Ok(encode_face_contacts_on_mesh(
        &mesh,
        limit,
        tolerance,
        only.as_ref(),
    ))
}

fn decode_handle_face_contacts_opts(
    raw: &[u8],
) -> Result<(f64, f64, Option<HashSet<i32>>), KernelError> {
    if raw.is_empty() {
        return Ok((f64::INFINITY, 1e-6, None));
    }
    let mut r = BinReader::new(raw);
    let flags = r.u32().ok_or_else(|| malformed("face_contacts"))?;
    if (flags & !FLAG_HAS_ONLY) != 0 {
        return Err(malformed("face_contacts"));
    }
    let only_len = r.u32().ok_or_else(|| malformed("face_contacts"))? as usize;
    let has_only = (flags & FLAG_HAS_ONLY) != 0;
    if !has_only && only_len != 0 {
        return Err(malformed("face_contacts"));
    }
    let limit = r.f64().ok_or_else(|| malformed("face_contacts"))?;
    let tolerance = r.f64().ok_or_else(|| malformed("face_contacts"))?;
    let only = if has_only {
        Some(r.i32_set(only_len).ok_or_else(|| malformed("face_contacts"))?)
    } else {
        None
    };
    if r.remaining() != 0 {
        return Err(malformed("face_contacts"));
    }
    Ok((limit, tolerance, only))
}

/// Exact face contacts of an FXEM v1 mesh snapshot.
///
/// Input payload layout (little-endian):
/// `[u32 flags, u32 fxem_len, u32 only_len, u32 0, f64 limit, f64 tolerance, i32 only[only_len], u8 fxem[fxem_len]]`.
///
/// Output blob layout (`rt.last_blob`):
/// `[u32 total, u32 count, (i32 face_a, i32 face_b, u32 contact_tag)[count]]`
/// where `contact_tag` is `1` (`touch`) or `2` (`cross`).
#[no_mangle]
pub extern "C" fn mk_mesh_intersect_face_contacts(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_blob(run_face_contacts(unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

fn run_handle_face_contacts(mesh_handle: u64, raw: &[u8]) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let (limit, tolerance, only) = decode_handle_face_contacts_opts(raw)?;
        let blob = encode_face_contacts_on_mesh(
            rt.mesh(mesh_handle)?,
            limit,
            tolerance,
            only.as_ref(),
        );
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Exact face contacts directly on a retained `EditMesh` handle (zero FXEM roundtrip).
///
/// Input payload layout (little-endian, or empty for defaults `limit=Infinity, tol=1e-6, only=None`):
/// `[u32 flags, u32 only_len, f64 limit, f64 tolerance, i32 only[only_len]]`.
#[no_mangle]
pub extern "C" fn mk_mesh_handle_face_contacts(
    mesh_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    run_handle_face_contacts(mesh_handle, unsafe { read_bytes(payload_ptr, payload_len) })
}

// ---- 2. Contact Pairs ---------------------------------------------------------------------

fn encode_contact_pairs_on_mesh(
    mesh: &EditMesh,
    faces: &HashSet<i32>,
    tolerance: f64,
) -> Vec<u8> {
    let mut pairs: Vec<(i32, i32)> = contact_pairs(mesh, faces, tolerance).into_iter().collect();
    pairs.sort_unstable();

    let mut w = BinWriter::with_capacity(4 + pairs.len() * 8);
    w.push_u32(pairs.len() as u32);
    for (a, b) in pairs {
        w.push_i32(a);
        w.push_i32(b);
    }
    w.finish()
}

fn run_contact_pairs(raw: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(raw);
    let fxem_len = r.u32().ok_or_else(|| malformed("contact_pairs"))? as usize;
    let faces_len = r.u32().ok_or_else(|| malformed("contact_pairs"))? as usize;
    let tolerance = r.f64().ok_or_else(|| malformed("contact_pairs"))?;
    let faces = r
        .i32_set(faces_len)
        .ok_or_else(|| malformed("contact_pairs"))?;
    let fxem_bytes = r.take(fxem_len).ok_or_else(|| malformed("contact_pairs"))?;
    if r.remaining() != 0 {
        return Err(malformed("contact_pairs"));
    }

    let mesh = decode_fxem_lenient(fxem_bytes)
        .map_err(|be| KernelError::invalid_value("fxem", be.message))?;
    Ok(encode_contact_pairs_on_mesh(&mesh, &faces, tolerance))
}

fn decode_handle_contact_pairs_opts(raw: &[u8]) -> Result<(HashSet<i32>, f64), KernelError> {
    if raw.is_empty() {
        return Ok((HashSet::new(), 1e-6));
    }
    let mut r = BinReader::new(raw);
    let faces_len = r.u32().ok_or_else(|| malformed("contact_pairs"))? as usize;
    let reserved = r.u32().ok_or_else(|| malformed("contact_pairs"))?;
    if reserved != 0 {
        return Err(malformed("contact_pairs"));
    }
    let tolerance = r.f64().ok_or_else(|| malformed("contact_pairs"))?;
    let faces = r
        .i32_set(faces_len)
        .ok_or_else(|| malformed("contact_pairs"))?;
    if r.remaining() != 0 {
        return Err(malformed("contact_pairs"));
    }
    Ok((faces, tolerance))
}

/// Deterministic sorted contact face pairs touching at least one face in `faces`.
///
/// Input payload layout (little-endian):
/// `[u32 fxem_len, u32 faces_len, f64 tolerance, i32 faces[faces_len], u8 fxem[fxem_len]]`.
///
/// Output blob layout (`rt.last_blob`):
/// `[u32 count, (i32 face_a, i32 face_b)[count]]` sorted ascending by `(face_a, face_b)`.
#[no_mangle]
pub extern "C" fn mk_mesh_intersect_contact_pairs(payload_ptr: u32, payload_len: u32) -> i32 {
    finish_blob(run_contact_pairs(unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

fn run_handle_contact_pairs(mesh_handle: u64, raw: &[u8]) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let (faces, tolerance) = decode_handle_contact_pairs_opts(raw)?;
        let blob = encode_contact_pairs_on_mesh(rt.mesh(mesh_handle)?, &faces, tolerance);
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Deterministic sorted contact face pairs directly on a retained `EditMesh` handle.
///
/// Input payload layout (little-endian, or empty for empty set):
/// `[u32 faces_len, u32 0, f64 tolerance, i32 faces[faces_len]]`.
#[no_mangle]
pub extern "C" fn mk_mesh_handle_contact_pairs(
    mesh_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    run_handle_contact_pairs(mesh_handle, unsafe { read_bytes(payload_ptr, payload_len) })
}

// ---- 3. Edge Components -------------------------------------------------------------------

fn encode_edge_components_on_mesh(mesh: &EditMesh) -> Vec<u8> {
    let comps = edge_components(mesh);
    let total_faces: usize = comps.faces.iter().map(Vec::len).sum();

    let mut w = BinWriter::with_capacity(8 + comps.faces.len() * 8 + total_faces * 4);
    w.push_u32(comps.faces.len() as u32);
    w.push_u32(total_faces as u32);
    for (list, &is_closed) in comps.faces.iter().zip(comps.closed.iter()) {
        w.push_u32(list.len() as u32);
        w.push_u32(u32::from(is_closed));
        for &face in list {
            w.push_i32(face);
        }
    }
    w.finish()
}

fn run_edge_components(fxem_bytes: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mesh = decode_fxem_lenient(fxem_bytes)
        .map_err(|be| KernelError::invalid_value("fxem", be.message))?;
    Ok(encode_edge_components_on_mesh(&mesh))
}

/// Edge-connected face components and closedness flags of an FXEM v1 mesh snapshot.
///
/// Output blob layout (`rt.last_blob`):
/// `[u32 component_count, u32 total_faces, (u32 face_count, u32 closed, i32 faces[face_count])[component_count]]`.
#[no_mangle]
pub extern "C" fn mk_mesh_intersect_edge_components(fxem_ptr: u32, fxem_len: u32) -> i32 {
    finish_blob(run_edge_components(unsafe {
        read_bytes(fxem_ptr, fxem_len)
    }))
}

/// Edge-connected face components and closedness flags directly on a retained `EditMesh` handle.
#[no_mangle]
pub extern "C" fn mk_mesh_handle_edge_components(mesh_handle: u64) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let blob = encode_edge_components_on_mesh(rt.mesh(mesh_handle)?);
        rt.last_blob = blob;
        Ok(0)
    })
}

// ---- 4. Single / Batch Triangle & Point-Triangle Queries ----------------------------------

fn run_triangles(op_id: u32, raw: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(raw);
    let count = r.u32().ok_or_else(|| malformed("triangles"))? as usize;
    let reserved = r.u32().ok_or_else(|| malformed("triangles"))?;
    if reserved != 0 {
        return Err(malformed("triangles"));
    }

    match op_id {
        OP_TRIANGLE_CONTACT | OP_CORNER_CONTACT | OP_EDGE_CONTACT => {
            let expected = count
                .checked_mul(TRI_CONTACT_RECORD_BYTES)
                .ok_or_else(|| malformed("triangles"))?;
            if r.remaining() != expected {
                return Err(malformed("triangles"));
            }
            let mut out = Vec::with_capacity(count);
            for _ in 0..count {
                let t1 = r.triangle().ok_or_else(|| malformed("triangles"))?;
                let t2 = r.triangle().ok_or_else(|| malformed("triangles"))?;
                let tolerance = r.f64().ok_or_else(|| malformed("triangles"))?;
                let contact = match op_id {
                    OP_TRIANGLE_CONTACT => triangle_contact_exact(&t1, &t2, tolerance),
                    OP_CORNER_CONTACT => corner_contact(&t1, &t2, tolerance),
                    _ => edge_contact(&t1, &t2, tolerance),
                };
                out.push(contact_to_u8(contact));
            }
            Ok(out)
        }
        OP_POINT_TRIANGLE_DISTANCE => {
            let expected = count
                .checked_mul(POINT_TRI_RECORD_BYTES)
                .ok_or_else(|| malformed("triangles"))?;
            if r.remaining() != expected {
                return Err(malformed("triangles"));
            }
            let mut w = BinWriter::with_capacity(count * 8);
            for _ in 0..count {
                let p = r.vec3().ok_or_else(|| malformed("triangles"))?;
                let t = r.triangle().ok_or_else(|| malformed("triangles"))?;
                w.push_f64(point_triangle_distance(p, &t));
            }
            Ok(w.finish())
        }
        _ => Err(KernelError::invalid_value(
            "opId",
            "expected 0 (triangle), 1 (corner), 2 (edge), or 3 (point-triangle-distance)",
        )),
    }
}

/// Single or batch exact triangle intersection / point-triangle distance queries.
///
/// `op_id`:
/// - `0`: `triangle_contact_exact` (`[u32 count, u32 0, (f64[9] t1, f64[9] t2, f64 tol)[count]]` -> `u8[count]`)
/// - `1`: `corner_contact` (same binary layout -> `u8[count]`)
/// - `2`: `edge_contact` (same binary layout -> `u8[count]`)
/// - `3`: `point_triangle_distance` (`[u32 count, u32 0, (f64[3] p, f64[9] t)[count]]` -> `f64[count]`)
#[no_mangle]
pub extern "C" fn mk_mesh_intersect_triangles(
    op_id: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    finish_blob(run_triangles(op_id, unsafe {
        read_bytes(payload_ptr, payload_len)
    }))
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_modeling_kernel::mesh::EditMesh;
    use forgeax_modeling_kernel::ops::primitives::{append_box, Attribution};
    use forgeax_modeling_kernel::uv::fxem::{encode_fxem, FxemNames};

    fn make_two_boxes_mesh(offset_x: f64) -> EditMesh {
        let mut mesh = EditMesh::new();
        let attr = Attribution {
            label: 0,
            material: 0,
            tag: -1,
        };
        append_box(&mut mesh, [1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0], attr).unwrap();
        append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [offset_x, 0.0, 0.0],
            attr,
        )
        .unwrap();
        mesh
    }

    fn encode_face_contacts_pkt(
        fxem: &[u8],
        limit: f64,
        tolerance: f64,
        only: Option<&[i32]>,
    ) -> Vec<u8> {
        let flags = if only.is_some() { FLAG_HAS_ONLY } else { 0 };
        let only_slice = only.unwrap_or(&[]);
        let mut w = BinWriter::with_capacity(32 + only_slice.len() * 4 + fxem.len());
        w.push_u32(flags);
        w.push_u32(fxem.len() as u32);
        w.push_u32(only_slice.len() as u32);
        w.push_u32(0);
        w.push_f64(limit);
        w.push_f64(tolerance);
        for &f in only_slice {
            w.push_i32(f);
        }
        w.buf.extend_from_slice(fxem);
        w.finish()
    }

    fn encode_contact_pairs_pkt(fxem: &[u8], faces: &[i32], tolerance: f64) -> Vec<u8> {
        let mut w = BinWriter::with_capacity(16 + faces.len() * 4 + fxem.len());
        w.push_u32(fxem.len() as u32);
        w.push_u32(faces.len() as u32);
        w.push_f64(tolerance);
        for &f in faces {
            w.push_i32(f);
        }
        w.buf.extend_from_slice(fxem);
        w.finish()
    }

    fn encode_tri_contact_pkt(queries: &[([Vec3; 3], [Vec3; 3], f64)]) -> Vec<u8> {
        let mut w = BinWriter::with_capacity(8 + queries.len() * TRI_CONTACT_RECORD_BYTES);
        w.push_u32(queries.len() as u32);
        w.push_u32(0);
        for (t1, t2, tol) in queries {
            for p in t1 {
                for &c in p {
                    w.push_f64(c);
                }
            }
            for p in t2 {
                for &c in p {
                    w.push_f64(c);
                }
            }
            w.push_f64(*tol);
        }
        w.finish()
    }

    fn encode_point_tri_pkt(queries: &[(Vec3, [Vec3; 3])]) -> Vec<u8> {
        let mut w = BinWriter::with_capacity(8 + queries.len() * POINT_TRI_RECORD_BYTES);
        w.push_u32(queries.len() as u32);
        w.push_u32(0);
        for (p, t) in queries {
            for &c in p {
                w.push_f64(c);
            }
            for v in t {
                for &c in v {
                    w.push_f64(c);
                }
            }
        }
        w.finish()
    }

    #[test]
    fn face_contacts_roundtrip_overlapping_limit_and_only_filter() {
        let mesh = make_two_boxes_mesh(0.5);
        let fxem = encode_fxem(&mesh, &FxemNames::from_mesh(&mesh));
        let decoded = decode_fxem_lenient(&fxem).unwrap();

        // Full query with huge JS limit
        let pkt = encode_face_contacts_pkt(&fxem, f64::INFINITY, 1e-6, None);
        let blob = run_face_contacts(&pkt).unwrap();
        let mut r = BinReader::new(&blob);
        let total = r.u32().unwrap();
        let count = r.u32().unwrap();
        assert!(total > 0);
        assert_eq!(total, count);
        let mut has_cross = false;
        for _ in 0..count {
            let fa = r.i32().unwrap();
            let fb = r.i32().unwrap();
            let tag = r.u32().unwrap();
            assert!(fa < fb);
            assert!(tag == CONTACT_TOUCH as u32 || tag == CONTACT_CROSS as u32);
            if tag == CONTACT_CROSS as u32 {
                has_cross = true;
            }
        }
        assert!(has_cross);
        assert_eq!(r.remaining(), 0);

        // Positive limit truncation preserves total
        let pkt_lim = encode_face_contacts_pkt(&fxem, 2.0, 1e-6, None);
        let blob_lim = run_face_contacts(&pkt_lim).unwrap();
        let mut rl = BinReader::new(&blob_lim);
        assert_eq!(rl.u32().unwrap(), total);
        assert_eq!(rl.u32().unwrap(), 2);

        // Negative limit matches JS Array.slice semantics
        let pkt_neg = encode_face_contacts_pkt(&fxem, -1.0, 1e-6, None);
        let blob_neg = run_face_contacts(&pkt_neg).unwrap();
        let mut rn = BinReader::new(&blob_neg);
        assert_eq!(rn.u32().unwrap(), total);
        assert_eq!(rn.u32().unwrap(), total.saturating_sub(1));

        // Explicit empty `only` set yields zero contacts
        let pkt_empty = encode_face_contacts_pkt(&fxem, 100.0, 1e-6, Some(&[]));
        let blob_empty = run_face_contacts(&pkt_empty).unwrap();
        let mut re = BinReader::new(&blob_empty);
        assert_eq!(re.u32().unwrap(), 0);
        assert_eq!(re.u32().unwrap(), 0);

        // Restricted `only` set matches direct Rust API on decoded FXEM mesh
        let only_faces = [0i32, 1i32];
        let pkt_only = encode_face_contacts_pkt(&fxem, 100.0, 1e-6, Some(&only_faces));
        let blob_only = run_face_contacts(&pkt_only).unwrap();
        let mut ro = BinReader::new(&blob_only);
        let only_set: HashSet<i32> = only_faces.into_iter().collect();
        let (expected_contacts, expected_total) =
            face_contacts(&decoded, 100, 1e-6, Some(&only_set));
        assert_eq!(ro.u32().unwrap() as usize, expected_total);
        assert_eq!(ro.u32().unwrap() as usize, expected_contacts.len());
    }

    #[test]
    fn contact_pairs_roundtrip_is_sorted_and_deterministic() {
        let mesh = make_two_boxes_mesh(0.5);
        let fxem = encode_fxem(&mesh, &FxemNames::from_mesh(&mesh));
        let decoded = decode_fxem_lenient(&fxem).unwrap();
        let faces: Vec<i32> = (0..6).collect();
        let pkt = encode_contact_pairs_pkt(&fxem, &faces, 1e-6);
        let blob = run_contact_pairs(&pkt).unwrap();

        let mut r = BinReader::new(&blob);
        let count = r.u32().unwrap() as usize;
        assert!(count > 0);
        let mut got = Vec::with_capacity(count);
        for _ in 0..count {
            let a = r.i32().unwrap();
            let b = r.i32().unwrap();
            assert!(a < b);
            got.push((a, b));
        }
        assert_eq!(r.remaining(), 0);
        let mut expected = got.clone();
        expected.sort_unstable();
        assert_eq!(got, expected);

        let face_set: HashSet<i32> = faces.into_iter().collect();
        let mut direct: Vec<(i32, i32)> = contact_pairs(&decoded, &face_set, 1e-6)
            .into_iter()
            .collect();
        direct.sort_unstable();
        assert_eq!(got, direct);
    }

    #[test]
    fn edge_components_roundtrip_detects_closed_and_open_shells() {
        use forgeax_modeling_kernel::ops::primitives::append_plane;

        let mut mesh = make_two_boxes_mesh(3.0);
        let attr = Attribution {
            label: 0,
            material: 0,
            tag: -1,
        };
        append_plane(&mut mesh, 1.0, 1.0, 1, 1, [0.0, 5.0, 0.0], attr).unwrap();
        let fxem = encode_fxem(&mesh, &FxemNames::from_mesh(&mesh));
        let blob = run_edge_components(&fxem).unwrap();

        let mut r = BinReader::new(&blob);
        let comp_count = r.u32().unwrap();
        let total_faces = r.u32().unwrap();
        assert_eq!(comp_count, 3);
        assert_eq!(total_faces, 13);
        let mut closed_shells = 0usize;
        let mut open_shells = 0usize;
        for _ in 0..comp_count {
            let fc = r.u32().unwrap();
            let closed = r.u32().unwrap();
            if closed == 1 {
                assert_eq!(fc, 6);
                closed_shells += 1;
            } else {
                assert_eq!(closed, 0);
                assert_eq!(fc, 1);
                open_shells += 1;
            }
            for _ in 0..fc {
                let f = r.i32().unwrap();
                assert!((0..13).contains(&f));
            }
        }
        assert_eq!(closed_shells, 2);
        assert_eq!(open_shells, 1);
        assert_eq!(r.remaining(), 0);
    }

    #[test]
    fn triangles_batch_roundtrip_all_four_ops() {
        // 0: triangle_contact_exact (crossing, separated, touching)
        let cross_a = [[0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [0.0, 2.0, 0.0]];
        let cross_b = [[0.5, 0.5, -1.0], [0.5, 0.5, 1.0], [2.0, 2.0, 0.0]];
        let apart_b = [[0.0, 0.0, 5.0], [2.0, 0.0, 5.0], [0.0, 2.0, 5.0]];
        let touch_b = [[0.0, 0.0, 0.0], [-1.0, 0.0, 0.0], [0.0, -1.0, 0.0]];
        let tri_pkt = encode_tri_contact_pkt(&[
            (cross_a, cross_b, 0.0),
            (cross_a, apart_b, 0.0),
            (cross_a, touch_b, 0.0),
        ]);
        let tri_out = run_triangles(OP_TRIANGLE_CONTACT, &tri_pkt).unwrap();
        assert_eq!(tri_out, vec![CONTACT_CROSS, CONTACT_NONE, CONTACT_TOUCH]);

        // 1: corner_contact (shared vertex at index 0)
        let corner_a = [[0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [0.0, 2.0, 0.0]];
        let corner_b = [[0.0, 0.0, 0.0], [-2.0, 0.0, 0.0], [0.0, -2.0, 0.0]];
        let corner_overlap = [[0.0, 0.0, 0.0], [1.0, 0.5, 0.0], [0.5, 1.0, 0.0]];
        let corner_pkt = encode_tri_contact_pkt(&[
            (corner_a, corner_b, 0.0),
            (corner_a, corner_overlap, 0.0),
        ]);
        let corner_out = run_triangles(OP_CORNER_CONTACT, &corner_pkt).unwrap();
        assert_eq!(corner_out, vec![CONTACT_NONE, CONTACT_CROSS]);

        // 2: edge_contact (shared edge, non-coplanar vs folded coplanar opposite facing)
        let edge_a = [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]];
        let edge_perp = [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]];
        let edge_fold_same = [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.5, 0.5, 0.0]];
        let edge_pkt = encode_tri_contact_pkt(&[
            (edge_a, edge_perp, 0.0),
            (edge_a, edge_fold_same, 0.0),
        ]);
        let edge_out = run_triangles(OP_EDGE_CONTACT, &edge_pkt).unwrap();
        assert_eq!(edge_out, vec![CONTACT_NONE, CONTACT_CROSS]);

        // 3: point_triangle_distance
        let tri = [[0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [0.0, 2.0, 0.0]];
        let pt_pkt = encode_point_tri_pkt(&[
            ([0.5, 0.5, 3.0], tri),
            ([0.0, 0.0, 0.0], tri),
            ([-3.0, -4.0, 0.0], tri),
        ]);
        let pt_out = run_triangles(OP_POINT_TRIANGLE_DISTANCE, &pt_pkt).unwrap();
        let mut r = BinReader::new(&pt_out);
        assert!((r.f64().unwrap() - 3.0).abs() < 1e-12);
        assert!(r.f64().unwrap().abs() < 1e-12);
        assert!((r.f64().unwrap() - 5.0).abs() < 1e-12);
        assert_eq!(r.remaining(), 0);
    }

    #[test]
    fn malformed_payloads_and_unknown_ops_fail_cleanly() {
        assert!(run_face_contacts(&[]).is_err());
        assert!(run_contact_pairs(&[0u8; 8]).is_err());
        assert!(run_edge_components(b"not-fxem").is_err());
        assert!(run_triangles(99, &[0u8; 8]).is_err());
        assert!(run_triangles(OP_TRIANGLE_CONTACT, &[1, 0, 0, 0, 0, 0, 0, 0]).is_err());
        assert_eq!(mk_mesh_intersect_triangles(99, 0, 0), -1);
    }

    #[test]
    fn handle_queries_match_fxem_outputs_and_reject_invalid_handles() {
        use crate::{mk_mesh_dispose, RT};
        use forgeax_modeling_kernel::ops::primitives::append_plane;

        let mut mesh = make_two_boxes_mesh(0.5);
        let attr = Attribution {
            label: 0,
            material: 0,
            tag: -1,
        };
        append_plane(&mut mesh, 1.0, 1.0, 1, 1, [0.0, 5.0, 0.0], attr).unwrap();

        let fxem = encode_fxem(&mesh, &FxemNames::from_mesh(&mesh));
        let decoded = decode_fxem_lenient(&fxem).unwrap();
        let handle = RT.with(|rt| rt.borrow_mut().meshes.insert(decoded).0);

        // 1. edge_components
        let fxem_ec = run_edge_components(&fxem).unwrap();
        assert_eq!(mk_mesh_handle_edge_components(handle), 0);
        let handle_ec = RT.with(|rt| rt.borrow().last_blob.clone());
        assert_eq!(handle_ec, fxem_ec);

        // 2. face_contacts (default empty payload + filtered payload)
        let fxem_fc = run_face_contacts(&encode_face_contacts_pkt(
            &fxem,
            f64::INFINITY,
            1e-6,
            None,
        ))
        .unwrap();
        assert_eq!(mk_mesh_handle_face_contacts(handle, 0, 0), 0);
        let handle_fc = RT.with(|rt| rt.borrow().last_blob.clone());
        assert_eq!(handle_fc, fxem_fc);

        let only_faces = [0i32, 1i32];
        let fxem_fc_only = run_face_contacts(&encode_face_contacts_pkt(
            &fxem,
            100.0,
            1e-6,
            Some(&only_faces),
        ))
        .unwrap();
        let mut wf = BinWriter::with_capacity(24 + only_faces.len() * 4);
        wf.push_u32(FLAG_HAS_ONLY);
        wf.push_u32(only_faces.len() as u32);
        wf.push_f64(100.0);
        wf.push_f64(1e-6);
        for &f in &only_faces {
            wf.push_i32(f);
        }
        let fc_opts = wf.finish();
        assert_eq!(run_handle_face_contacts(handle, &fc_opts), 0);
        let handle_fc_only = RT.with(|rt| rt.borrow().last_blob.clone());
        assert_eq!(handle_fc_only, fxem_fc_only);

        // 3. contact_pairs
        let faces: Vec<i32> = (0..6).collect();
        let fxem_cp = run_contact_pairs(&encode_contact_pairs_pkt(&fxem, &faces, 1e-6)).unwrap();
        let mut wc = BinWriter::with_capacity(16 + faces.len() * 4);
        wc.push_u32(faces.len() as u32);
        wc.push_u32(0);
        wc.push_f64(1e-6);
        for &f in &faces {
            wc.push_i32(f);
        }
        let cp_opts = wc.finish();
        assert_eq!(run_handle_contact_pairs(handle, &cp_opts), 0);
        let handle_cp = RT.with(|rt| rt.borrow().last_blob.clone());
        assert_eq!(handle_cp, fxem_cp);

        // Empty payload -> 0 pairs
        assert_eq!(mk_mesh_handle_contact_pairs(handle, 0, 0), 0);
        let empty_cp = RT.with(|rt| rt.borrow().last_blob.clone());
        assert_eq!(empty_cp, vec![0, 0, 0, 0]);

        // Dispose handle -> all handle queries fail with < 0
        assert_eq!(mk_mesh_dispose(handle), 0);
        assert!(mk_mesh_handle_edge_components(handle) < 0);
        assert!(mk_mesh_handle_face_contacts(handle, 0, 0) < 0);
        assert!(mk_mesh_handle_contact_pairs(handle, 0, 0) < 0);
    }
}
