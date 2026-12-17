pub mod canvas2d_batch;
pub mod ui_batch;

pub struct ByteCursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> ByteCursor<'a> {
    pub fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    pub fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.pos)
    }

    pub fn read_u8(&mut self) -> Result<u8, String> {
        if self.remaining() < 1 {
            return Err("unexpected EOF reading u8".to_owned());
        }
        let v = self.bytes[self.pos];
        self.pos += 1;
        Ok(v)
    }

    pub fn read_bool(&mut self) -> Result<bool, String> {
        Ok(self.read_u8()? != 0)
    }

    pub fn read_u32(&mut self) -> Result<u32, String> {
        if self.remaining() < 4 {
            return Err("unexpected EOF reading u32".to_owned());
        }
        let mut buf = [0u8; 4];
        buf.copy_from_slice(&self.bytes[self.pos..self.pos + 4]);
        self.pos += 4;
        Ok(u32::from_le_bytes(buf))
    }

    pub fn read_i32(&mut self) -> Result<i32, String> {
        Ok(self.read_u32()? as i32)
    }

    pub fn read_u64(&mut self) -> Result<u64, String> {
        if self.remaining() < 8 {
            return Err("unexpected EOF reading u64".to_owned());
        }
        let mut buf = [0u8; 8];
        buf.copy_from_slice(&self.bytes[self.pos..self.pos + 8]);
        self.pos += 8;
        Ok(u64::from_le_bytes(buf))
    }

    pub fn read_f64(&mut self) -> Result<f64, String> {
        if self.remaining() < 8 {
            return Err("unexpected EOF reading f64".to_owned());
        }
        let mut buf = [0u8; 8];
        buf.copy_from_slice(&self.bytes[self.pos..self.pos + 8]);
        self.pos += 8;
        Ok(f64::from_le_bytes(buf))
    }

    pub fn read_bytes(&mut self) -> Result<&'a [u8], String> {
        let len = self.read_u32()? as usize;
        if self.remaining() < len {
            return Err(format!(
                "unexpected EOF reading byte slice (need {len}, have {})",
                self.remaining()
            ));
        }
        let slice = &self.bytes[self.pos..self.pos + len];
        self.pos += len;
        Ok(slice)
    }

    pub fn read_str(&mut self) -> Result<&'a str, String> {
        let slice = self.read_bytes()?;
        std::str::from_utf8(slice).map_err(|e| format!("invalid UTF-8 in batch stream: {e}"))
    }

    pub fn read_f64_vec(&mut self) -> Result<Vec<f64>, String> {
        let count = self.read_u32()? as usize;
        if self.remaining() < count.saturating_mul(8) {
            return Err("unexpected EOF reading f64 array".to_owned());
        }
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push(self.read_f64()?);
        }
        Ok(out)
    }

    pub fn read_string_vec(&mut self) -> Result<Vec<String>, String> {
        let count = self.read_u32()? as usize;
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            out.push(self.read_str()?.to_owned());
        }
        Ok(out)
    }

    pub fn read_fixed4(&mut self) -> Result<[u8; 4], String> {
        if self.remaining() < 4 {
            return Err("unexpected EOF reading magic".to_owned());
        }
        let mut buf = [0u8; 4];
        buf.copy_from_slice(&self.bytes[self.pos..self.pos + 4]);
        self.pos += 4;
        Ok(buf)
    }
}
