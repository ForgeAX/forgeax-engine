use std::collections::HashSet;
use std::fmt::Write as _;

#[cfg(feature = "brep")]
use forgeax_modeling_kernel::brep::types::Frame;
use forgeax_modeling_kernel::mesh::geom::Vec3;
use forgeax_modeling_kernel::query::interference::Affine;

/// Borrow an input in WASM linear memory. Empty ABI inputs may carry offset 0.
///
/// # Safety
/// Nonempty spans must be aligned, initialized, and readable for the borrow.
/// The caller keeps the allocation alive and excludes overlapping writes.
#[inline]
pub(crate) unsafe fn input_slice<'a, T>(ptr: u32, len: usize) -> &'a [T] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const T, len)
    }
}

/// Borrow writable WASM scratch storage.
///
/// # Safety
/// Nonempty spans must be aligned, initialized, writable, and exclusively
/// borrowed for the returned lifetime. The caller keeps the allocation alive.
#[inline]
pub(crate) unsafe fn output_slice<'a, T>(ptr: u32, len: usize) -> &'a mut [T] {
    if len == 0 {
        &mut []
    } else {
        std::slice::from_raw_parts_mut(ptr as *mut T, len)
    }
}

/// Checked cursor over little-endian ABI packets.
pub(crate) struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    pub(crate) fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    pub(crate) fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    pub(crate) fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        if end > self.buf.len() {
            return None;
        }
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Some(slice)
    }

    pub(crate) fn align8(&mut self) -> Option<()> {
        let rem = self.pos & 7;
        if rem != 0 {
            self.take(8 - rem)?;
        }
        Some(())
    }

    pub(crate) fn utf8(&mut self, len: usize) -> Option<String> {
        let raw = self.take(len)?;
        std::str::from_utf8(raw).ok().map(str::to_string)
    }

    pub(crate) fn bool_byte(&mut self) -> Option<bool> {
        match self.u8()? {
            0 => Some(false),
            1 => Some(true),
            _ => None,
        }
    }

    #[cfg(feature = "brep")]
    pub(crate) fn frame(&mut self) -> Option<Frame> {
        Some(Frame {
            o: self.p3()?,
            x: self.p3()?,
            y: self.p3()?,
            z: self.p3()?,
        })
    }

    pub(crate) fn u32(&mut self) -> Option<u32> {
        let b = self.take(4)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    pub(crate) fn i32(&mut self) -> Option<i32> {
        self.u32().map(|v| v as i32)
    }

    pub(crate) fn u64(&mut self) -> Option<u64> {
        let b = self.take(8)?;
        Some(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    pub(crate) fn f64(&mut self) -> Option<f64> {
        let b = self.take(8)?;
        Some(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    pub(crate) fn str_owned(&mut self) -> Option<String> {
        let len = self.u32()? as usize;
        let bytes = self.take(len)?;
        std::str::from_utf8(bytes).ok().map(str::to_string)
    }

    pub(crate) fn edge_pairs(&mut self, pair_count: usize) -> Option<Vec<[u32; 2]>> {
        let byte_len = pair_count.checked_mul(8)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(pair_count);
        for chunk in raw.chunks_exact(8) {
            let a = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            let b = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
            out.push([a, b]);
        }
        Some(out)
    }

    pub(crate) fn u8(&mut self) -> Option<u8> {
        Some(self.take(1)?[0])
    }

    pub(crate) fn u16(&mut self) -> Option<u16> {
        let b = self.take(2)?;
        Some(u16::from_le_bytes([b[0], b[1]]))
    }

    pub(crate) fn p2(&mut self) -> Option<[f64; 2]> {
        Some([self.f64()?, self.f64()?])
    }

    pub(crate) fn p3(&mut self) -> Option<[f64; 3]> {
        Some([self.f64()?, self.f64()?, self.f64()?])
    }

    pub(crate) fn affine(&mut self) -> Option<Affine> {
        let mut out = [0.0f64; 12];
        for slot in &mut out {
            *slot = self.f64()?;
        }
        Some(out)
    }

    pub(crate) fn u64_vec(&mut self, count: usize) -> Option<Vec<u64>> {
        self.read_vec(count, u64::from_le_bytes)
    }

    pub(crate) fn triangle(&mut self) -> Option<[Vec3; 3]> {
        Some([self.p3()?, self.p3()?, self.p3()?])
    }

    pub(crate) fn i32_set(&mut self, count: usize) -> Option<HashSet<i32>> {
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

    pub(crate) fn padded_str(&mut self) -> Option<String> {
        let value = self.str_owned()?;
        self.align8()?;
        Some(value)
    }

    pub(crate) fn utf8_str(&mut self) -> Option<String> {
        let len = self.u32()? as usize;
        let value =
            std::str::from_utf8(self.buf.get(self.pos..self.pos.checked_add(len)?)?).ok()?;
        self.pos += len;
        Some(value.to_owned())
    }

    fn read_vec<T, const N: usize>(
        &mut self,
        count: usize,
        decode: impl Fn([u8; N]) -> T,
    ) -> Option<Vec<T>> {
        let raw = self.take(count.checked_mul(N)?)?;
        let mut out = Vec::with_capacity(count);
        for bytes in raw.chunks_exact(N) {
            out.push(decode(bytes.try_into().unwrap()));
        }
        Some(out)
    }

    pub(crate) fn p2_vec(&mut self, count: usize) -> Option<Vec<[f64; 2]>> {
        self.read_vec(count, |bytes: [u8; 16]| {
            [
                f64::from_le_bytes(bytes[..8].try_into().unwrap()),
                f64::from_le_bytes(bytes[8..].try_into().unwrap()),
            ]
        })
    }

    pub(crate) fn p3_vec(&mut self, count: usize) -> Option<Vec<[f64; 3]>> {
        self.read_vec(count, |bytes: [u8; 24]| {
            [
                f64::from_le_bytes(bytes[..8].try_into().unwrap()),
                f64::from_le_bytes(bytes[8..16].try_into().unwrap()),
                f64::from_le_bytes(bytes[16..].try_into().unwrap()),
            ]
        })
    }

    pub(crate) fn u32_vec(&mut self, count: usize) -> Option<Vec<u32>> {
        self.read_vec(count, u32::from_le_bytes)
    }

    pub(crate) fn i32_vec(&mut self, count: usize) -> Option<Vec<i32>> {
        self.read_vec(count, i32::from_le_bytes)
    }

    pub(crate) fn f64_vec(&mut self, count: usize) -> Option<Vec<f64>> {
        self.read_vec(count, f64::from_le_bytes)
    }
}

/// Owns a little-endian response packet until it is published to the ABI.
pub(crate) struct BinWriter {
    buf: Vec<u8>,
}

impl BinWriter {
    pub(crate) fn with_capacity(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
        }
    }

    pub(crate) fn push_u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    pub(crate) fn push_u16(&mut self, v: u16) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub(crate) fn push_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub(crate) fn push_i32(&mut self, v: i32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub(crate) fn push_u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub(crate) fn push_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_bits().to_le_bytes());
    }

    pub(crate) fn push_p2(&mut self, p: [f64; 2]) {
        self.push_f64(p[0]);
        self.push_f64(p[1]);
    }

    pub(crate) fn push_p3(&mut self, p: [f64; 3]) {
        self.push_f64(p[0]);
        self.push_f64(p[1]);
        self.push_f64(p[2]);
    }

    #[cfg(feature = "brep")]
    pub(crate) fn push_frame(&mut self, f: &Frame) {
        self.push_p3(f.o);
        self.push_p3(f.x);
        self.push_p3(f.y);
        self.push_p3(f.z);
    }

    pub(crate) fn push_bytes(&mut self, s: &[u8]) {
        self.buf.extend_from_slice(s);
    }

    pub(crate) fn pad8(&mut self) {
        let rem = self.buf.len() & 7;
        if rem != 0 {
            self.buf.resize(self.buf.len() + (8 - rem), 0);
        }
    }

    pub(crate) fn finish(self) -> Vec<u8> {
        self.buf
    }

    pub(crate) fn with_json_header(json: &str, align: usize, binary_capacity: usize) -> Self {
        let jb = json.as_bytes();
        let header_len = 4 + jb.len();
        let padded = (header_len + (align - 1)) & !(align - 1);
        let mut buf = Vec::with_capacity(padded + binary_capacity);
        buf.extend_from_slice(&(jb.len() as u32).to_le_bytes());
        buf.extend_from_slice(jb);
        buf.resize(padded, 0u8);
        Self { buf }
    }

    pub(crate) fn push_u32_slice(&mut self, s: &[u32]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    pub(crate) fn push_i32_slice(&mut self, s: &[i32]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    pub(crate) fn push_f64_slice(&mut self, s: &[f64]) {
        for &v in s {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }
}

pub(crate) fn pack_json_and_payload(json: &str, payload: &[u8]) -> Vec<u8> {
    let jb = json.as_bytes();
    let mut out = Vec::with_capacity(4 + jb.len() + payload.len());
    out.extend_from_slice(&(jb.len() as u32).to_le_bytes());
    out.extend_from_slice(jb);
    out.extend_from_slice(payload);
    out
}

pub(crate) fn json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "\"Infinity\"".to_string()
        } else {
            "\"-Infinity\"".to_string()
        }
    } else {
        "\"NaN\"".to_string()
    }
}

pub(crate) fn quote_basic_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub(crate) fn quote_control_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub(crate) fn quote_json(s: &str) -> String {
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
