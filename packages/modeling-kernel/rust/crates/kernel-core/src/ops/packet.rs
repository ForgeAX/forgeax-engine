//! Compact binary-input / JSON-output packet helpers for Rust modeling operators.
//!
//! Avoids wide scalar C-ABI signatures when bridging rich modeling operators
//! from TypeScript into `packages/modeling-kernel/rust/crates/kernel-core`.

use crate::error::json_escape;

/// Bounds-checked little-endian binary reader for operator parameter packets.
pub struct BinReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    #[inline]
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    #[inline]
    pub fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }

    pub fn u8(&mut self) -> Result<u8, OpError> {
        if self.pos >= self.data.len() {
            return Err(OpError::internal("unexpected end of packet reading u8"));
        }
        let v = self.data[self.pos];
        self.pos += 1;
        Ok(v)
    }

    pub fn bool(&mut self) -> Result<bool, OpError> {
        Ok(self.u8()? != 0)
    }

    pub fn u32(&mut self) -> Result<u32, OpError> {
        let bytes = self.take(4)?;
        Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    pub fn i32(&mut self) -> Result<i32, OpError> {
        let bytes = self.take(4)?;
        Ok(i32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    pub fn f64(&mut self) -> Result<f64, OpError> {
        let bytes = self.take(8)?;
        Ok(f64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]))
    }

    pub fn vec2(&mut self) -> Result<[f64; 2], OpError> {
        Ok([self.f64()?, self.f64()?])
    }

    pub fn vec3(&mut self) -> Result<[f64; 3], OpError> {
        Ok([self.f64()?, self.f64()?, self.f64()?])
    }

    pub fn string(&mut self) -> Result<String, OpError> {
        let len = self.u32()? as usize;
        let bytes = self.take(len)?;
        std::str::from_utf8(bytes)
            .map(|s| s.to_string())
            .map_err(|_| OpError::internal("invalid UTF-8 in packet string"))
    }

    pub fn opt_string(&mut self) -> Result<Option<String>, OpError> {
        if self.bool()? {
            Ok(Some(self.string()?))
        } else {
            Ok(None)
        }
    }

    pub fn opt_f64(&mut self) -> Result<Option<f64>, OpError> {
        if self.bool()? {
            Ok(Some(self.f64()?))
        } else {
            Ok(None)
        }
    }

    pub fn opt_i32(&mut self) -> Result<Option<i32>, OpError> {
        if self.bool()? {
            Ok(Some(self.i32()?))
        } else {
            Ok(None)
        }
    }

    pub fn opt_u32(&mut self) -> Result<Option<u32>, OpError> {
        if self.bool()? {
            Ok(Some(self.u32()?))
        } else {
            Ok(None)
        }
    }

    pub fn opt_vec3(&mut self) -> Result<Option<[f64; 3]>, OpError> {
        if self.bool()? {
            Ok(Some(self.vec3()?))
        } else {
            Ok(None)
        }
    }

    pub fn vec_i32(&mut self) -> Result<Vec<i32>, OpError> {
        let len = self.u32()? as usize;
        let bytes = self.take(len.saturating_mul(4))?;
        let mut out = Vec::with_capacity(len);
        for chunk in bytes.chunks_exact(4) {
            out.push(i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(out)
    }

    pub fn vec_u32(&mut self) -> Result<Vec<u32>, OpError> {
        let len = self.u32()? as usize;
        let bytes = self.take(len.saturating_mul(4))?;
        let mut out = Vec::with_capacity(len);
        for chunk in bytes.chunks_exact(4) {
            out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(out)
    }

    pub fn vec_f64(&mut self) -> Result<Vec<f64>, OpError> {
        let len = self.u32()? as usize;
        let bytes = self.take(len.saturating_mul(8))?;
        let mut out = Vec::with_capacity(len);
        for chunk in bytes.chunks_exact(8) {
            out.push(f64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]));
        }
        Ok(out)
    }

    pub fn bytes(&mut self) -> Result<&'a [u8], OpError> {
        let len = self.u32()? as usize;
        self.take(len)
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], OpError> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| OpError::internal("packet offset overflow"))?;
        if end > self.data.len() {
            return Err(OpError::internal("unexpected end of packet"));
        }
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Ok(slice)
    }
}

/// Structured modeling error serialized verbatim across the WASM packet boundary.
#[derive(Debug, Clone)]
pub struct OpError {
    pub code: &'static str,
    pub expected: String,
    pub detail_json: String,
    pub hint: Option<String>,
}

impl OpError {
    pub fn new(code: &'static str, expected: impl Into<String>) -> Self {
        Self {
            code,
            expected: expected.into(),
            detail_json: "{}".to_string(),
            hint: None,
        }
    }

    pub fn invalid_argument(expected: impl Into<String>) -> Self {
        Self::new("model-invalid-argument", expected)
    }

    pub fn precondition(expected: impl Into<String>) -> Self {
        Self::new("model-precondition", expected)
    }

    pub fn degenerate(expected: impl Into<String>) -> Self {
        Self::new("model-degenerate", expected)
    }

    pub fn no_effect(expected: impl Into<String>) -> Self {
        Self::new("model-op-no-effect", expected)
    }

    pub fn internal(expected: impl Into<String>) -> Self {
        Self::new("model-internal", expected)
    }

    pub fn with_detail(mut self, detail_json: impl Into<String>) -> Self {
        self.detail_json = detail_json.into();
        self
    }

    pub fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    pub fn to_json(&self) -> String {
        let hint = match &self.hint {
            Some(h) => json_escape(h),
            None => "null".to_string(),
        };
        format!(
            "{{\"code\":{},\"expected\":{},\"detail\":{},\"hint\":{}}}",
            json_escape(self.code),
            json_escape(&self.expected),
            self.detail_json,
            hint
        )
    }
}

/// Structured operator diagnostic (`info` / `warn`).
#[derive(Debug, Clone)]
pub struct OpDiagnosticMsg {
    pub severity: &'static str,
    pub message: String,
    pub detail_json: Option<String>,
}

impl OpDiagnosticMsg {
    pub fn info(message: impl Into<String>) -> Self {
        Self {
            severity: "info",
            message: message.into(),
            detail_json: None,
        }
    }

    pub fn warn(message: impl Into<String>) -> Self {
        Self {
            severity: "warn",
            message: message.into(),
            detail_json: None,
        }
    }

    pub fn with_detail(mut self, detail_json: impl Into<String>) -> Self {
        self.detail_json = Some(detail_json.into());
        self
    }

    pub fn to_json(&self) -> String {
        match &self.detail_json {
            Some(d) => format!(
                "{{\"severity\":{},\"message\":{},\"detail\":{}}}",
                json_escape(self.severity),
                json_escape(&self.message),
                d
            ),
            None => format!(
                "{{\"severity\":{},\"message\":{}}}",
                json_escape(self.severity),
                json_escape(&self.message)
            ),
        }
    }
}

/// Operator outcome payload serialized to JSON into `rt.last_blob`.
#[derive(Debug, Clone, Default)]
pub struct OpReportPacket {
    pub roles: Vec<(String, u32)>,
    pub diagnostics: Vec<OpDiagnosticMsg>,
    pub repair_json: Option<String>,
    pub extra_json: Option<String>,
    pub new_tags: Vec<String>,
    pub new_labels: Vec<String>,
    pub new_roles: Vec<String>,
    pub new_materials: Vec<String>,
}

impl OpReportPacket {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_role(&mut self, name: impl Into<String>, count: u32) {
        if count == 0 {
            return;
        }
        let key = name.into();
        if let Some((_, c)) = self.roles.iter_mut().find(|(k, _)| *k == key) {
            *c += count;
        } else {
            self.roles.push((key, count));
        }
    }

    pub fn with_role(mut self, name: impl Into<String>, count: u32) -> Self {
        self.add_role(name, count);
        self
    }

    pub fn push_diag(&mut self, diag: OpDiagnosticMsg) {
        self.diagnostics.push(diag);
    }

    pub fn to_ok_json(&self) -> String {
        let mut s = String::from("{\"ok\":true,\"roles\":{");
        for (i, (k, v)) in self.roles.iter().enumerate() {
            if i > 0 {
                s.push(',');
            }
            s.push_str(&json_escape(k));
            s.push(':');
            s.push_str(&v.to_string());
        }
        s.push_str("},\"diagnostics\":[");
        for (i, d) in self.diagnostics.iter().enumerate() {
            if i > 0 {
                s.push(',');
            }
            s.push_str(&d.to_json());
        }
        s.push(']');
        if let Some(ref repair) = self.repair_json {
            s.push_str(",\"repair\":");
            s.push_str(repair);
        }
        if let Some(ref extra) = self.extra_json {
            s.push_str(",\"extra\":");
            s.push_str(extra);
        }
        if !self.new_tags.is_empty()
            || !self.new_labels.is_empty()
            || !self.new_roles.is_empty()
            || !self.new_materials.is_empty()
        {
            s.push_str(",\"newNames\":{");
            let mut first = true;
            for (field, items) in [
                ("tags", &self.new_tags),
                ("labels", &self.new_labels),
                ("roles", &self.new_roles),
                ("materials", &self.new_materials),
            ] {
                if items.is_empty() {
                    continue;
                }
                if !first {
                    s.push(',');
                }
                first = false;
                s.push_str(&json_escape(field));
                s.push_str(":[");
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        s.push(',');
                    }
                    s.push_str(&json_escape(item));
                }
                s.push(']');
            }
            s.push('}');
        }
        s.push('}');
        s
    }
}

pub type OpPacketResult = Result<OpReportPacket, OpError>;

pub fn serialize_packet_result(result: OpPacketResult) -> Vec<u8> {
    match result {
        Ok(report) => report.to_ok_json().into_bytes(),
        Err(err) => format!("{{\"ok\":false,\"error\":{}}}", err.to_json()).into_bytes(),
    }
}

pub fn json_f64(v: f64) -> String {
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

pub fn json_vec3(v: [f64; 3]) -> String {
    format!("[{},{},{}]", json_f64(v[0]), json_f64(v[1]), json_f64(v[2]))
}
