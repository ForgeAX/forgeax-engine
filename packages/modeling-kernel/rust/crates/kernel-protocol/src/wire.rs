//! Binary wire constants and bounds-checked little-endian reader/writer for the `FXM1` protocol.

use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};

/// Request magic `"FXM1"` little-endian.
pub const FXM1_MAGIC: u32 = 0x314D_5846;
/// Receipt magic `"FXR1"` little-endian.
pub const FXR1_MAGIC: u32 = 0x3152_5846;
/// Parallel batch envelope magic `"FXP1"` little-endian.
pub const FXP1_MAGIC: u32 = 0x3150_5846;
/// Current protocol version.
pub const FXM1_VERSION: u32 = 1;

// Receipt blob kinds
pub const BLOB_FMEX: u32 = 1;
pub const BLOB_FXEM: u32 = 2;
pub const BLOB_STATS_JSON: u32 = 3;

// Primitives & snapshot
pub const OP_LOAD_FXEM: u16 = 1;
pub const OP_BOX: u16 = 2;
pub const OP_PLANE: u16 = 3;
pub const OP_SPHERE: u16 = 4;
pub const OP_CYLINDER: u16 = 5;
pub const OP_TORUS: u16 = 6;

// Selection & attribution
pub const OP_SELECT_ALL_FACES: u16 = 10;
pub const OP_SELECT_FXSL_FACES: u16 = 11;
pub const OP_SELECT_FXSL_EDGES: u16 = 12;
pub const OP_SELECT_ALL_EDGES: u16 = 13;
pub const OP_TAG_FACES: u16 = 14;
pub const OP_SET_MATERIAL: u16 = 15;
pub const OP_MARK_EDGE_FLAGS: u16 = 16;

// Transforms
pub const OP_TRANSLATE: u16 = 20;
pub const OP_ROTATE: u16 = 21;
pub const OP_SCALE: u16 = 22;

// Topology & remesh
pub const OP_EXTRUDE: u16 = 30;
pub const OP_INSET: u16 = 31;
pub const OP_BEVEL: u16 = 32;
pub const OP_MIRROR: u16 = 33;
pub const OP_SUBDIVIDE: u16 = 34;
pub const OP_OFFSET: u16 = 35;
pub const OP_WELD: u16 = 36;
pub const OP_FLIP_FACES: u16 = 37;
pub const OP_DELETE_FACES: u16 = 38;
pub const OP_BOOLEAN_FXEM: u16 = 39;
pub const OP_REMESH: u16 = 40;
pub const OP_SIMPLIFY: u16 = 41;

// UV operations
pub const OP_UV_PROJECT: u16 = 50;
pub const OP_UV_UNWRAP: u16 = 51;
pub const OP_UV_PACK: u16 = 52;
pub const OP_UV_AUTO: u16 = 53;

// Exports & inspection
pub const OP_EXPORT_FMEX: u16 = 60;
pub const OP_EXPORT_FXEM: u16 = 61;
pub const OP_MESH_STATS: u16 = 62;

pub fn malformed(field: &'static str, reason: &'static str) -> KernelError {
    KernelError::new(KernelErrorCode::InvalidArgument, field, reason)
}

pub struct BinReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    pub fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }

    pub fn read_bytes(&mut self, n: usize) -> Result<&'a [u8], KernelError> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| malformed("payload", "length overflow"))?;
        if end > self.data.len() {
            return Err(malformed("payload", "unexpected end of binary stream"));
        }
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    pub fn read_u8(&mut self) -> Result<u8, KernelError> {
        Ok(self.read_bytes(1)?[0])
    }

    pub fn read_u16(&mut self) -> Result<u16, KernelError> {
        let b = self.read_bytes(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    pub fn pos(&self) -> usize {
        self.pos
    }

    pub fn skip_pad8(&mut self) -> Result<(), KernelError> {
        let rem = self.pos & 7;
        if rem != 0 {
            let _ = self.read_bytes(8 - rem)?;
        }
        Ok(())
    }

    pub fn read_u32(&mut self) -> Result<u32, KernelError> {
        let b = self.read_bytes(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    pub fn read_i32(&mut self) -> Result<i32, KernelError> {
        let b = self.read_bytes(4)?;
        Ok(i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    pub fn read_f32(&mut self) -> Result<f32, KernelError> {
        let b = self.read_bytes(4)?;
        Ok(f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    pub fn read_u32_vec(&mut self, count: usize) -> Result<Vec<u32>, KernelError> {
        let nbytes = count
            .checked_mul(4)
            .ok_or_else(|| malformed("payload", "u32 slice length overflow"))?;
        let raw = self.read_bytes(nbytes)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(4) {
            out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(out)
    }

    pub fn read_i32_vec(&mut self, count: usize) -> Result<Vec<i32>, KernelError> {
        let nbytes = count
            .checked_mul(4)
            .ok_or_else(|| malformed("payload", "i32 slice length overflow"))?;
        let raw = self.read_bytes(nbytes)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(4) {
            out.push(i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(out)
    }

    pub fn read_f32_vec(&mut self, count: usize) -> Result<Vec<f32>, KernelError> {
        let nbytes = count
            .checked_mul(4)
            .ok_or_else(|| malformed("payload", "f32 slice length overflow"))?;
        let raw = self.read_bytes(nbytes)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(4) {
            out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(out)
    }

    pub fn read_f64_vec(&mut self, count: usize) -> Result<Vec<f64>, KernelError> {
        let nbytes = count
            .checked_mul(8)
            .ok_or_else(|| malformed("payload", "f64 slice length overflow"))?;
        let raw = self.read_bytes(nbytes)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(8) {
            out.push(f64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]));
        }
        Ok(out)
    }

    pub fn read_u64(&mut self) -> Result<u64, KernelError> {
        let b = self.read_bytes(8)?;
        Ok(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    pub fn read_f64(&mut self) -> Result<f64, KernelError> {
        let b = self.read_bytes(8)?;
        Ok(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    pub fn read_vec3(&mut self) -> Result<[f64; 3], KernelError> {
        Ok([self.read_f64()?, self.read_f64()?, self.read_f64()?])
    }

    pub fn read_str(&mut self) -> Result<&'a str, KernelError> {
        let len = self.read_u32()? as usize;
        let bytes = self.read_bytes(len)?;
        std::str::from_utf8(bytes).map_err(|_| malformed("string", "invalid UTF-8 string"))
    }

    pub fn read_blob(&mut self) -> Result<&'a [u8], KernelError> {
        let len = self.read_u32()? as usize;
        self.read_bytes(len)
    }
}

pub struct BinWriter {
    buf: Vec<u8>,
}

impl BinWriter {
    pub fn with_capacity(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
        }
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub fn pad8(&mut self) {
        let rem = self.buf.len() & 7;
        if rem != 0 {
            self.buf.resize(self.buf.len() + (8 - rem), 0);
        }
    }

    pub fn push_u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    pub fn push_u16(&mut self, v: u16) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn push_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn push_i32(&mut self, v: i32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn push_u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn push_f32(&mut self, v: f32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn push_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn push_bytes(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    pub fn push_blob(&mut self, bytes: &[u8]) {
        self.push_u32(bytes.len() as u32);
        self.push_bytes(bytes);
    }

    pub fn push_str(&mut self, s: &str) {
        self.push_blob(s.as_bytes());
    }

    pub fn push_u32_slice(&mut self, values: &[u32]) {
        self.buf.reserve(values.len() * 4);
        for &v in values {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    pub fn push_i32_slice(&mut self, values: &[i32]) {
        self.buf.reserve(values.len() * 4);
        for &v in values {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    pub fn push_f32_slice(&mut self, values: &[f32]) {
        self.buf.reserve(values.len() * 4);
        for &v in values {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    pub fn push_f64_slice(&mut self, values: &[f64]) {
        self.buf.reserve(values.len() * 8);
        for &v in values {
            self.buf.extend_from_slice(&v.to_le_bytes());
        }
    }

    pub fn finish(self) -> Vec<u8> {
        self.buf
    }
}
