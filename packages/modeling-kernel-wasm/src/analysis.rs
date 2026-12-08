//! Zero-copy C-ABI WASM exports for Deviation, Interference (with arena-managed `PartSet`),
//! Shut-Lines, Watertight/Coverage, and full-contract Lowpoly.
//!
//! Status convention for `-> i32` exports:
//! - `0`: succeeded (`rt.last_blob` holds UTF-8 JSON)
//! - `1`: domain/validation error (`rt.last_blob` holds structured `BevelError` JSON)
//! - `< 0`: kernel/FFI error (invalid handle, invalid UTF-8, malformed binary payload)

use std::cell::RefCell;
use std::fmt::Write as _;

use forgeax_modeling_kernel::arena::{Arena, Handle};
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::mesh::{CornerChannelKind, EditMesh};
use forgeax_modeling_kernel::ops::bevel_full::BevelError;
use forgeax_modeling_kernel::ops::lowpoly::{
    lowpoly_full, LowpolyFullOptions, LowpolyQuadOptions, LowpolyTagsOptions, LowpolyUnionMode,
    LowpolyUnionOptions, LowpolyUvOptions,
};
use forgeax_modeling_kernel::query::deviation::{
    extract_tri_soup, surface_deviation, SurfaceDeviation,
};
use forgeax_modeling_kernel::query::interference::{
    closest_pair, closest_point, pair_interference, part_distance_opts, test_pose,
    validate_contacts, Affine, ClosestPairResult, ClosestPointResult, ContactKind,
    ContactValidationEntry, ContactValidationReport, ContactValidationStatus, DesignedContact,
    FitCheck, InterferenceBasis, InterferenceReason, InterferenceStatus, PairInterferenceOptions,
    PairInterferenceResult, PartDistanceResult, PartSet, PartSoupInput, PoseOptions, PoseReport,
    DEFAULT_INTERFERENCE_TOLERANCE,
};
use forgeax_modeling_kernel::query::shut_lines::{
    measure_shut_lines, PreResolvedBreak, ShutLineOptions,
};
use forgeax_modeling_kernel::query::watertight::{check_watertight, WatertightOptions};
use forgeax_modeling_kernel::uv::fxem::decode_fxem;
use forgeax_modeling_kernel::uv::pack_full::{
    PackDensitySpec, PackFill, PackJobParams, PackMethod, PackOrient, PackStack, PackTilesSpec,
    TileBy,
};
use forgeax_modeling_kernel::uv::unwrap_full::UnwrapMethod;

use crate::{kernel_status, read_i32_slice, RT};

thread_local! {
    pub(crate) static PART_SETS: RefCell<Arena<PartSet>> = RefCell::new(Arena::new());
}

// ---- Memory & Binary Packet Helpers -------------------------------------------------------

#[inline]
unsafe fn read_bytes<'a>(ptr: u32, len: u32) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u8, len as usize)
    }
}

fn read_utf8_slice<'a>(bytes: &'a [u8], field: &'static str) -> Result<&'a str, KernelError> {
    std::str::from_utf8(bytes).map_err(|_| KernelError::invalid_value(field, "invalid UTF-8"))
}

fn malformed(field: &'static str) -> KernelError {
    KernelError::invalid_value(field, "malformed binary payload")
}

struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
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

    fn u8(&mut self) -> Option<u8> {
        Some(self.take(1)?[0])
    }

    fn u32(&mut self) -> Option<u32> {
        let b = self.take(4)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn f64(&mut self) -> Option<f64> {
        let b = self.take(8)?;
        Some(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn affine(&mut self) -> Option<Affine> {
        let mut out = [0.0f64; 12];
        for slot in &mut out {
            *slot = self.f64()?;
        }
        Some(out)
    }

    fn f64_vec(&mut self, count: usize) -> Option<Vec<f64>> {
        let byte_len = count.checked_mul(8)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(8) {
            out.push(f64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]));
        }
        Some(out)
    }

    fn u32_vec(&mut self, count: usize) -> Option<Vec<u32>> {
        let byte_len = count.checked_mul(4)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(4) {
            out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Some(out)
    }

    fn i32_vec(&mut self, count: usize) -> Option<Vec<i32>> {
        let byte_len = count.checked_mul(4)?;
        let raw = self.take(byte_len)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.chunks_exact(4) {
            out.push(i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Some(out)
    }

    fn str_owned(&mut self) -> Option<String> {
        let len = self.u32()? as usize;
        let bytes = self.take(len)?;
        std::str::from_utf8(bytes).ok().map(str::to_string)
    }
}

// ---- Minimal Zero-Dependency JSON Parser & Formatter --------------------------------------

#[derive(Debug, Clone)]
enum JsonVal {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsonVal>),
    Object(Vec<(String, JsonVal)>),
}

impl JsonVal {
    fn get(&self, key: &str) -> Option<&JsonVal> {
        match self {
            JsonVal::Object(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    fn as_bool(&self) -> Option<bool> {
        match self {
            JsonVal::Bool(b) => Some(*b),
            _ => None,
        }
    }

    fn as_f64(&self) -> Option<f64> {
        match self {
            JsonVal::Number(v) => Some(*v),
            JsonVal::String(s) => match s.as_str() {
                "Infinity" => Some(f64::INFINITY),
                "-Infinity" => Some(f64::NEG_INFINITY),
                "NaN" => Some(f64::NAN),
                _ => None,
            },
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.peek() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self) -> Result<JsonVal, String> {
        self.skip_ws();
        match self.peek() {
            Some(b'n') => self.expect_literal(b"null").map(|()| JsonVal::Null),
            Some(b't') => self.expect_literal(b"true").map(|()| JsonVal::Bool(true)),
            Some(b'f') => self.expect_literal(b"false").map(|()| JsonVal::Bool(false)),
            Some(b'"') => self.parse_string().map(JsonVal::String),
            Some(b'[') => self.parse_array(),
            Some(b'{') => self.parse_object(),
            Some(b'-' | b'0'..=b'9') => self.parse_number(),
            Some(ch) => Err(format!(
                "unexpected byte 0x{ch:02x} at offset {}",
                self.pos
            )),
            None => Err("unexpected end of JSON input".to_string()),
        }
    }

    fn expect_literal(&mut self, lit: &[u8]) -> Result<(), String> {
        if self.bytes.get(self.pos..self.pos + lit.len()) == Some(lit) {
            self.pos += lit.len();
            Ok(())
        } else {
            Err(format!("invalid JSON literal at offset {}", self.pos))
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        let Some(slice) = self.bytes.get(self.pos..self.pos + 4) else {
            return Err("truncated \\u escape".to_string());
        };
        let s = std::str::from_utf8(slice).map_err(|_| "invalid UTF-8 in \\u escape".to_string())?;
        let v = u16::from_str_radix(s, 16).map_err(|_| "invalid hex in \\u escape".to_string())?;
        self.pos += 4;
        Ok(v)
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.peek() != Some(b'"') {
            return Err(format!("expected '\"' at offset {}", self.pos));
        }
        self.pos += 1;
        let mut out = String::new();
        while let Some(b) = self.peek() {
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                let Some(esc) = self.peek() else {
                    return Err("unterminated escape".to_string());
                };
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\x08'),
                    b'f' => out.push('\x0c'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code)
                            && self.bytes.get(self.pos..self.pos + 2) == Some(b"\\u")
                        {
                            self.pos += 2;
                            let low = self.parse_hex4()?;
                            if (0xDC00..=0xDFFF).contains(&low) {
                                let cp = 0x10000
                                    + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                if let Some(ch) = char::from_u32(cp) {
                                    out.push(ch);
                                    continue;
                                }
                            }
                            return Err("invalid surrogate pair".to_string());
                        }
                        let ch = char::from_u32(code as u32)
                            .ok_or_else(|| "invalid unicode scalar".to_string())?;
                        out.push(ch);
                    }
                    _ => return Err(format!("invalid escape '\\{}'", esc as char)),
                }
            } else {
                let rest = std::str::from_utf8(&self.bytes[self.pos..])
                    .map_err(|_| "invalid UTF-8 in JSON string".to_string())?;
                let ch = rest.chars().next().unwrap();
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        Err("unterminated JSON string".to_string())
    }

    fn parse_number(&mut self) -> Result<JsonVal, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        let mut digits = 0usize;
        while let Some(b'0'..=b'9') = self.peek() {
            self.pos += 1;
            digits += 1;
        }
        if digits == 0 {
            return Err(format!("invalid JSON number at offset {start}"));
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            let mut frac = 0usize;
            while let Some(b'0'..=b'9') = self.peek() {
                self.pos += 1;
                frac += 1;
            }
            if frac == 0 {
                return Err(format!("invalid JSON fraction at offset {start}"));
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            let mut exp = 0usize;
            while let Some(b'0'..=b'9') = self.peek() {
                self.pos += 1;
                exp += 1;
            }
            if exp == 0 {
                return Err(format!("invalid JSON exponent at offset {start}"));
            }
        }
        let raw = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "invalid UTF-8 in JSON number".to_string())?;
        let val = raw
            .parse::<f64>()
            .map_err(|_| format!("invalid float '{raw}'"))?;
        Ok(JsonVal::Number(val))
    }

    fn parse_array(&mut self) -> Result<JsonVal, String> {
        self.pos += 1;
        self.skip_ws();
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonVal::Array(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonVal::Array(items));
                }
                _ => return Err(format!("expected ',' or ']' at offset {}", self.pos)),
            }
        }
    }

    fn parse_object(&mut self) -> Result<JsonVal, String> {
        self.pos += 1;
        self.skip_ws();
        let mut entries = Vec::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonVal::Object(entries));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err(format!("expected ':' at offset {}", self.pos));
            }
            self.pos += 1;
            let val = self.parse_value()?;
            entries.push((key, val));
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonVal::Object(entries));
                }
                _ => return Err(format!("expected ',' or '}}' at offset {}", self.pos)),
            }
        }
    }
}

fn parse_json(input: &str) -> Result<JsonVal, String> {
    let mut parser = JsonParser::new(input);
    let val = parser.parse_value()?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err(format!("trailing characters at offset {}", parser.pos));
    }
    Ok(val)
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

fn json_f64(v: f64) -> String {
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

fn fmt_vec3(v: [f64; 3]) -> String {
    format!("[{},{},{}]", json_f64(v[0]), json_f64(v[1]), json_f64(v[2]))
}

fn fmt_i32_array(vals: &[i32]) -> String {
    let mut out = String::from("[");
    for (i, &v) in vals.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "{v}");
    }
    out.push(']');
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

// ---- Interference Decoders & Serializers --------------------------------------------------

fn parse_string_array_json(input: &str) -> Result<Vec<String>, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let val = parse_json(trimmed)?;
    let JsonVal::Array(items) = val else {
        return Err("expected a JSON array of part tag strings".to_string());
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(s) = item.as_str() else {
            return Err("every part tag entry must be a string".to_string());
        };
        out.push(s.to_string());
    }
    Ok(out)
}

fn parse_designed_contacts(val: &JsonVal) -> Result<Vec<DesignedContact>, String> {
    let JsonVal::Array(items) = val else {
        return Err("contacts must be an array".to_string());
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(JsonVal::Array(parts)) = item.get("parts") else {
            return Err("contact missing parts tuple".to_string());
        };
        if parts.len() != 2 {
            return Err("contact.parts must have length 2".to_string());
        }
        let Some(p0) = parts[0].as_str() else {
            return Err("contact.parts[0] must be a string".to_string());
        };
        let Some(p1) = parts[1].as_str() else {
            return Err("contact.parts[1] must be a string".to_string());
        };
        let kind = match item.get("kind") {
            None | Some(JsonVal::Null) => ContactKind::Seat,
            Some(v) => match v.as_str() {
                Some("seat") => ContactKind::Seat,
                Some("fit") => ContactKind::Fit,
                _ => return Err("contact.kind must be 'seat' or 'fit'".to_string()),
            },
        };
        let tolerance = match item.get("tolerance") {
            None | Some(JsonVal::Null) => None,
            Some(v) => Some(v.as_f64().ok_or_else(|| "contact.tolerance must be a number".to_string())?),
        };
        let gap = match item.get("gap") {
            None | Some(JsonVal::Null) => None,
            Some(JsonVal::Array(g)) if g.len() == 2 => {
                let lo = g[0].as_f64().ok_or_else(|| "contact.gap[0] must be a number".to_string())?;
                let hi = g[1].as_f64().ok_or_else(|| "contact.gap[1] must be a number".to_string())?;
                Some([lo, hi])
            }
            _ => return Err("contact.gap must be a 2-number tuple".to_string()),
        };
        out.push(DesignedContact {
            parts: [p0.to_string(), p1.to_string()],
            kind,
            tolerance,
            gap,
        });
    }
    Ok(out)
}

fn parse_pose_options(root: &JsonVal) -> Result<PoseOptions, String> {
    let mut opts = PoseOptions::default();
    let src = match root.get("options") {
        Some(v) if !matches!(v, JsonVal::Null) => v,
        _ => root,
    };
    if let Some(v) = src.get("tolerance") {
        if !matches!(v, JsonVal::Null) {
            opts.tolerance = v
                .as_f64()
                .ok_or_else(|| "options.tolerance must be a number".to_string())?;
        }
    }
    if let Some(v) = src.get("suggest") {
        if !matches!(v, JsonVal::Null) {
            opts.suggest = v
                .as_bool()
                .ok_or_else(|| "options.suggest must be a boolean".to_string())?;
        }
    }
    if let Some(v) = src.get("checkFits").or_else(|| src.get("check_fits")) {
        if !matches!(v, JsonVal::Null) {
            opts.check_fits = v
                .as_bool()
                .ok_or_else(|| "options.checkFits must be a boolean".to_string())?;
        }
    }
    Ok(opts)
}

fn parse_pair_options(json_str: &str, relative: Option<Affine>) -> Result<PairInterferenceOptions, String> {
    let mut opts = PairInterferenceOptions {
        relative,
        ..PairInterferenceOptions::default()
    };
    let trimmed = json_str.trim();
    if trimmed.is_empty() {
        return Ok(opts);
    }
    let root = parse_json(trimmed)?;
    if let Some(v) = root.get("tolerance") {
        if !matches!(v, JsonVal::Null) {
            opts.tolerance = v
                .as_f64()
                .ok_or_else(|| "options.tolerance must be a number".to_string())?;
        }
    }
    if let Some(v) = root
        .get("designedTolerance")
        .or_else(|| root.get("designed_tolerance"))
    {
        if !matches!(v, JsonVal::Null) {
            opts.designed_tolerance = Some(
                v.as_f64()
                    .ok_or_else(|| "options.designedTolerance must be a number".to_string())?,
            );
        }
    }
    if let Some(v) = root.get("suggest") {
        if !matches!(v, JsonVal::Null) {
            opts.suggest = v
                .as_bool()
                .ok_or_else(|| "options.suggest must be a boolean".to_string())?;
        }
    }
    Ok(opts)
}

fn status_str(s: InterferenceStatus) -> &'static str {
    match s {
        InterferenceStatus::Confirmed => "confirmed",
        InterferenceStatus::Candidate => "candidate",
        InterferenceStatus::Designed => "designed",
    }
}

fn reason_str(r: InterferenceReason) -> &'static str {
    match r {
        InterferenceReason::Penetration => "penetration",
        InterferenceReason::Contained => "contained",
        InterferenceReason::Contact => "contact",
        InterferenceReason::Through => "through",
    }
}

fn basis_str(b: InterferenceBasis) -> &'static str {
    match b {
        InterferenceBasis::Depth => "depth",
        InterferenceBasis::Reach => "reach",
    }
}

fn contact_validation_status_str(s: ContactValidationStatus) -> &'static str {
    match s {
        ContactValidationStatus::Within => "within",
        ContactValidationStatus::Apart => "apart",
        ContactValidationStatus::Exceeded => "exceeded",
        ContactValidationStatus::Mismatch => "mismatch",
        ContactValidationStatus::UnknownPart => "unknown-part",
    }
}

fn serialize_pair_result(p: &PairInterferenceResult) -> String {
    let mut out = format!(
        "{{\"parts\":[{},{}],\"status\":{},\"reason\":{},\"basis\":{},\"depth\":{},\"reach\":{},\"triangles\":{},\"faces\":[{},{}],\"at\":{}",
        json_escape(&p.parts[0]),
        json_escape(&p.parts[1]),
        json_escape(status_str(p.status)),
        json_escape(reason_str(p.reason)),
        json_escape(basis_str(p.basis)),
        json_f64(p.depth),
        json_f64(p.reach),
        p.triangles,
        fmt_i32_array(&p.faces[0]),
        fmt_i32_array(&p.faces[1]),
        fmt_vec3(p.at),
    );
    if let Some(mv) = p.suggested_move {
        out.push_str(",\"suggestedMove\":");
        out.push_str(&fmt_vec3(mv));
    }
    out.push('}');
    out
}

fn serialize_fit_check(f: &FitCheck) -> String {
    format!(
        "{{\"parts\":[{},{}],\"gap\":[{},{}],\"min\":{},\"max\":{},\"pass\":{}}}",
        json_escape(&f.parts[0]),
        json_escape(&f.parts[1]),
        json_f64(f.gap[0]),
        json_f64(f.gap[1]),
        json_f64(f.min),
        json_f64(f.max),
        if f.pass { "true" } else { "false" },
    )
}

fn serialize_pose_report(rep: &PoseReport) -> String {
    let pairs: Vec<String> = rep.pairs.iter().map(serialize_pair_result).collect();
    let fits: Vec<String> = rep.fits.iter().map(serialize_fit_check).collect();
    format!(
        "{{\"pass\":{},\"confirmed\":{},\"candidates\":{},\"designed\":{},\"tested\":{},\"pairs\":[{}],\"fits\":[{}]}}",
        if rep.pass { "true" } else { "false" },
        rep.confirmed,
        rep.candidates,
        rep.designed,
        rep.tested,
        pairs.join(","),
        fits.join(","),
    )
}

fn serialize_part_distance(res: Option<PartDistanceResult>) -> String {
    match res {
        Some(r) => format!("{{\"distance\":{}}}", json_f64(r.distance)),
        None => "null".to_string(),
    }
}

fn serialize_closest_point(res: Option<ClosestPointResult>) -> String {
    match res {
        Some(r) => format!(
            "{{\"point\":{},\"normal\":{},\"distance\":{}}}",
            fmt_vec3(r.point),
            fmt_vec3(r.normal),
            json_f64(r.distance),
        ),
        None => "null".to_string(),
    }
}

fn serialize_closest_pair(res: Option<ClosestPairResult>) -> String {
    match res {
        Some(r) => format!(
            "{{\"onA\":{},\"onB\":{},\"distance\":{}}}",
            fmt_vec3(r.on_a),
            fmt_vec3(r.on_b),
            json_f64(r.distance),
        ),
        None => "null".to_string(),
    }
}

fn serialize_contact_entry(e: &ContactValidationEntry) -> String {
    let mut out = format!(
        "{{\"parts\":[{},{}],\"status\":{},\"depth\":{},\"tolerance\":{}",
        json_escape(&e.parts[0]),
        json_escape(&e.parts[1]),
        json_escape(contact_validation_status_str(e.status)),
        json_f64(e.depth),
        json_f64(e.tolerance),
    );
    if let Some(d) = e.distance {
        let _ = write!(out, ",\"distance\":{}", json_f64(d));
    }
    if let Some([lo, hi]) = e.gap {
        let _ = write!(out, ",\"gap\":[{},{}]", json_f64(lo), json_f64(hi));
    }
    if let Some([ref fa, ref fb]) = e.excused_faces {
        let _ = write!(
            out,
            ",\"excusedFaces\":[{},{}]",
            fmt_i32_array(fa),
            fmt_i32_array(fb)
        );
    }
    out.push('}');
    out
}

fn serialize_contact_report(rep: &ContactValidationReport) -> String {
    let entries: Vec<String> = rep.entries.iter().map(serialize_contact_entry).collect();
    format!(
        "{{\"exceeded\":{},\"entries\":[{}]}}",
        if rep.exceeded { "true" } else { "false" },
        entries.join(","),
    )
}

fn serialize_surface_deviation(dev: &SurfaceDeviation) -> String {
    format!(
        "{{\"distance\":{{\"max\":{},\"mean\":{},\"rms\":{}}},\"signed\":{{\"inside\":{{\"max\":{},\"p95\":{}}},\"outside\":{{\"max\":{},\"p95\":{}}}}}}}",
        json_f64(dev.distance.max),
        json_f64(dev.distance.mean),
        json_f64(dev.distance.rms),
        json_f64(dev.signed.inside.max),
        json_f64(dev.signed.inside.p95),
        json_f64(dev.signed.outside.max),
        json_f64(dev.signed.outside.p95),
    )
}

// ---- Soup Validation & Binary Packet Runners ----------------------------------------------

fn validate_soup_indices(pos: &[f64], tris: &[u32], field: &'static str) -> Result<(), KernelError> {
    if pos.len() % 3 != 0 || tris.len() % 3 != 0 {
        return Err(KernelError::invalid_value(
            field,
            "positions and triangle index arrays must have lengths divisible by 3",
        ));
    }
    let vert_count = pos.len() / 3;
    for &idx in tris {
        if (idx as usize) >= vert_count {
            return Err(KernelError::invalid_value(
                field,
                "triangle vertex index out of range",
            ));
        }
    }
    Ok(())
}

fn decode_part_soups_packet(raw: &[u8]) -> Result<Vec<PartSoupInput>, KernelError> {
    let mut r = BinReader::new(raw);
    let part_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let mut inputs = Vec::with_capacity(part_count);
    for _ in 0..part_count {
        let name = r.str_owned().ok_or_else(|| malformed("payload"))?;
        let closed = r.u8().ok_or_else(|| malformed("payload"))? != 0;
        let pos_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
        let pos = r.f64_vec(pos_len).ok_or_else(|| malformed("payload"))?;
        let tris_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
        let tris = r.u32_vec(tris_len).ok_or_else(|| malformed("payload"))?;
        let tri_face_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
        let tri_face = r.i32_vec(tri_face_len).ok_or_else(|| malformed("payload"))?;
        validate_soup_indices(&pos, &tris, "soups")?;
        inputs.push(PartSoupInput {
            name,
            closed,
            pos,
            tris,
            tri_face,
        });
    }
    Ok(inputs)
}

fn run_soup_surface_deviation(raw: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(raw);
    let ref_pos_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let ref_tris_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let subj_pos_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let subj_tris_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
    let ref_pos = r.f64_vec(ref_pos_len).ok_or_else(|| malformed("payload"))?;
    let subj_pos = r.f64_vec(subj_pos_len).ok_or_else(|| malformed("payload"))?;
    let ref_tris = r.u32_vec(ref_tris_len).ok_or_else(|| malformed("payload"))?;
    let subj_tris = r.u32_vec(subj_tris_len).ok_or_else(|| malformed("payload"))?;
    validate_soup_indices(&ref_pos, &ref_tris, "refSoup")?;
    validate_soup_indices(&subj_pos, &subj_tris, "subjSoup")?;
    let dev = surface_deviation(&ref_pos, &ref_tris, &subj_pos, &subj_tris);
    Ok(serialize_surface_deviation(&dev).into_bytes())
}

// ---- LowpolyFullOptions JSON Decoder ------------------------------------------------------

fn lp_invalid(expected: impl Into<String>, detail_json: String) -> BevelError {
    BevelError {
        code: "model-invalid-argument",
        message: expected.into(),
        detail_json,
        hint: None,
    }
}

fn parse_channel_name(name: &str) -> Option<CornerChannelKind> {
    match name {
        "uv0" => Some(CornerChannelKind::Uv0),
        "uv1" => Some(CornerChannelKind::Uv1),
        "uv2" => Some(CornerChannelKind::Uv2),
        "uv3" => Some(CornerChannelKind::Uv3),
        "uv4" => Some(CornerChannelKind::Uv4),
        "uv5" => Some(CornerChannelKind::Uv5),
        "uv6" => Some(CornerChannelKind::Uv6),
        "uv7" => Some(CornerChannelKind::Uv7),
        "color" => Some(CornerChannelKind::Color),
        _ => None,
    }
}

fn parse_padding_texels(val: &JsonVal) -> Result<usize, BevelError> {
    if let Some(n) = val.as_f64() {
        if n.is_finite() && n >= 0.0 && n.fract() == 0.0 {
            return Ok(n as usize);
        }
        return Err(lp_invalid(
            "padding is a non-negative integer",
            format!("{{\"padding\":{}}}", json_f64(n)),
        ));
    }
    if let Some(mips) = val.get("mips").and_then(JsonVal::as_f64) {
        if mips.is_finite() && mips >= 0.0 && mips <= 10.0 && mips.fract() == 0.0 {
            return Ok(1usize << ((mips as usize) + 1));
        }
        return Err(lp_invalid(
            "padding.mips is an integer in [0, 10]",
            format!("{{\"mips\":{}}}", json_f64(mips)),
        ));
    }
    Err(lp_invalid("padding is a non-negative integer", "{}".to_string()))
}

fn parse_pack_params(val: &JsonVal, resolution: usize, padding: usize) -> Result<PackJobParams, BevelError> {
    let mut rotate = true;
    let mut rotate_step = 90usize;
    if let Some(r) = val.get("rotate") {
        if let Some(b) = r.as_bool() {
            rotate = b;
        } else if let Some(step) = r.get("step").and_then(JsonVal::as_f64) {
            rotate = true;
            rotate_step = step as usize;
        }
    }
    if let Some(step) = val
        .get("rotateStep")
        .or_else(|| val.get("rotate_step"))
        .and_then(JsonVal::as_f64)
    {
        rotate_step = step as usize;
    }
    let normalize = val
        .get("normalize")
        .and_then(JsonVal::as_bool)
        .unwrap_or(true);
    let method = match val.get("method").and_then(JsonVal::as_str) {
        None | Some("skyline") => PackMethod::Skyline,
        Some("raster") => PackMethod::Raster,
        Some(other) => {
            return Err(lp_invalid(
                "pack.method is 'skyline' or 'raster'",
                format!("{{\"method\":{}}}", json_escape(other)),
            ));
        }
    };
    let stack = match val.get("stack") {
        None | Some(JsonVal::Null) | Some(JsonVal::Bool(false)) => PackStack::None,
        Some(JsonVal::Bool(true)) => PackStack::Congruent,
        Some(v) => match v.as_str() {
            Some("none") => PackStack::None,
            Some("congruent") => PackStack::Congruent,
            Some("mirrored") => PackStack::Mirrored,
            _ => {
                return Err(lp_invalid(
                    "pack.stack is false, true, 'congruent', or 'mirrored'",
                    "{}".to_string(),
                ));
            }
        },
    };
    let mirror_tolerance = val
        .get("mirrorTolerance")
        .or_else(|| val.get("mirror_tolerance"))
        .and_then(JsonVal::as_f64);
    let orient = match val.get("orient").and_then(JsonVal::as_str) {
        None | Some("minimal") => PackOrient::Minimal,
        Some("straight") => PackOrient::Straight,
        Some("worldUp") | Some("world-up") => PackOrient::WorldUp,
        Some(other) => {
            return Err(lp_invalid(
                "pack.orient is 'minimal', 'straight', or 'worldUp'",
                format!("{{\"orient\":{}}}", json_escape(other)),
            ));
        }
    };
    let snap = val.get("snap").and_then(JsonVal::as_bool).unwrap_or(false);
    let groups = match val.get("groups") {
        None | Some(JsonVal::Null) => None,
        Some(JsonVal::Array(items)) => {
            let mut g = Vec::with_capacity(items.len());
            for item in items {
                if let Some(s) = item.as_str() {
                    g.push(s.to_string());
                }
            }
            Some(g)
        }
        _ => None,
    };
    let fill = match val.get("fill").and_then(JsonVal::as_str) {
        None => None,
        Some("proportional") => Some(PackFill::Proportional),
        Some("tight") => Some(PackFill::Tight),
        Some(other) => {
            return Err(lp_invalid(
                "pack.fill is 'proportional' or 'tight'",
                format!("{{\"fill\":{}}}", json_escape(other)),
            ));
        }
    };
    let tiles = match val.get("tiles") {
        None | Some(JsonVal::Null) => None,
        Some(tv) => {
            let across = tv
                .get("across")
                .and_then(JsonVal::as_f64)
                .unwrap_or(1.0)
                .max(0.0) as usize;
            let down = tv
                .get("down")
                .and_then(JsonVal::as_f64)
                .map(|d| d.max(0.0) as usize);
            let by = match tv.get("by").and_then(JsonVal::as_str) {
                None | Some("group") => TileBy::Group,
                Some("zone") => TileBy::Zone,
                Some("fit") => TileBy::Fit,
                Some(other) => {
                    return Err(lp_invalid(
                        "pack.tiles.by is 'group', 'zone', or 'fit'",
                        format!("{{\"by\":{}}}", json_escape(other)),
                    ));
                }
            };
            let zones = match tv.get("zones") {
                Some(JsonVal::Object(entries)) => {
                    let mut z = Vec::with_capacity(entries.len());
                    for (k, v) in entries {
                        if let JsonVal::Array(pair) = v {
                            if pair.len() == 2 {
                                let x = pair[0].as_f64().unwrap_or(0.0) as i32;
                                let y = pair[1].as_f64().unwrap_or(0.0) as i32;
                                z.push((k.clone(), [x, y]));
                            }
                        }
                    }
                    Some(z)
                }
                _ => None,
            };
            Some(PackTilesSpec {
                across,
                down,
                by,
                zones,
            })
        }
    };
    let priority = match val.get("priority") {
        Some(JsonVal::Object(entries)) => {
            let mut p = Vec::with_capacity(entries.len());
            for (k, v) in entries {
                if let Some(n) = v.as_f64() {
                    p.push((k.clone(), n));
                }
            }
            Some(p)
        }
        _ => None,
    };
    let density = match val.get("density") {
        None | Some(JsonVal::Null) => None,
        Some(dv) => {
            let target = dv.get("target").and_then(JsonVal::as_f64);
            let tolerance = dv
                .get("tolerance")
                .and_then(JsonVal::as_f64)
                .unwrap_or(0.05);
            let parts = match dv.get("parts") {
                Some(JsonVal::Object(entries)) => {
                    let mut ps = Vec::with_capacity(entries.len());
                    for (k, v) in entries {
                        if let Some(n) = v.as_f64() {
                            ps.push((k.clone(), n));
                        }
                    }
                    Some(ps)
                }
                _ => None,
            };
            Some(PackDensitySpec {
                target,
                tolerance,
                parts,
            })
        }
    };
    Ok(PackJobParams {
        resolution,
        padding,
        rotate,
        normalize,
        method,
        rotate_step,
        stack,
        mirror_tolerance,
        orient,
        snap,
        groups,
        fill,
        tiles,
        priority,
        density,
    })
}

fn parse_vec3_list(val: &JsonVal) -> Result<Vec<[f64; 3]>, BevelError> {
    let JsonVal::Array(items) = val else {
        return Err(lp_invalid("expected array of 3D points", "{}".to_string()));
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let JsonVal::Array(coords) = item else {
            return Err(lp_invalid("expected 3-element point", "{}".to_string()));
        };
        if coords.len() != 3 {
            return Err(lp_invalid("expected 3-element point", "{}".to_string()));
        }
        out.push([
            coords[0].as_f64().unwrap_or(f64::NAN),
            coords[1].as_f64().unwrap_or(f64::NAN),
            coords[2].as_f64().unwrap_or(f64::NAN),
        ]);
    }
    Ok(out)
}

fn parse_lowpoly_options_json(input: &str) -> Result<LowpolyFullOptions, BevelError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Ok(LowpolyFullOptions::default());
    }
    let root = parse_json(trimmed).map_err(|e| lp_invalid(e, "{}".to_string()))?;
    let mut opts = LowpolyFullOptions::default();

    if let Some(u) = root.get("union") {
        if !matches!(u, JsonVal::Null) {
            let mode = match u.get("mode") {
                None | Some(JsonVal::Null) => LowpolyUnionMode::Auto,
                Some(v) => match v.as_str().and_then(LowpolyUnionMode::parse_str) {
                    Some(m) => m,
                    None => {
                        return Err(lp_invalid(
                            "union.mode is 'auto', 'exact', 'voxel', or 'none'",
                            "{}".to_string(),
                        ));
                    }
                },
            };
            let voxel_size = match u.get("voxelSize").or_else(|| u.get("voxel_size")) {
                None | Some(JsonVal::Null) => None,
                Some(v) => Some(v.as_f64().unwrap_or(f64::NAN)),
            };
            opts.union = LowpolyUnionOptions { mode, voxel_size };
        }
    }

    if let Some(v) = root.get("targetFaces").or_else(|| root.get("target_faces")) {
        let num = v.as_f64().unwrap_or(f64::NAN);
        if !(num.is_finite() && num.fract() == 0.0) {
            return Err(lp_invalid(
                "targetFaces is an integer >= 4",
                format!("{{\"targetFaces\":{}}}", json_f64(num)),
            ));
        }
        opts.target_faces = num as i64;
    }

    if let Some(v) = root.get("hardAngle").or_else(|| root.get("hard_angle")) {
        if !matches!(v, JsonVal::Null) {
            opts.hard_angle = v.as_f64().unwrap_or(f64::NAN);
        }
    }

    if let Some(v) = root.get("maxError").or_else(|| root.get("max_error")) {
        if !matches!(v, JsonVal::Null) {
            opts.max_error = Some(v.as_f64().unwrap_or(f64::NAN));
        }
    }

    if let Some(sil) = root.get("silhouette") {
        if !matches!(sil, JsonVal::Null) {
            if let Some(eyes) = sil.get("eyes") {
                if !matches!(eyes, JsonVal::Null) {
                    opts.silhouette_eyes = parse_vec3_list(eyes)?;
                }
            }
            if let Some(w) = sil.get("weight") {
                if !matches!(w, JsonVal::Null) {
                    opts.silhouette_weight = Some(w.as_f64().unwrap_or(f64::NAN));
                }
            }
        }
    }
    if let Some(eyes) = root
        .get("silhouetteEyes")
        .or_else(|| root.get("silhouette_eyes"))
    {
        if !matches!(eyes, JsonVal::Null) {
            opts.silhouette_eyes = parse_vec3_list(eyes)?;
        }
    }
    if let Some(w) = root
        .get("silhouetteWeight")
        .or_else(|| root.get("silhouette_weight"))
    {
        if !matches!(w, JsonVal::Null) {
            opts.silhouette_weight = Some(w.as_f64().unwrap_or(f64::NAN));
        }
    }

    if let Some(v) = root.get("slivers") {
        if !matches!(v, JsonVal::Null) {
            opts.slivers = Some(v.as_f64().unwrap_or(f64::NAN));
        }
    }

    if let Some(q) = root.get("quads") {
        match q {
            JsonVal::Bool(false) | JsonVal::Null => opts.quads = None,
            JsonVal::Bool(true) => opts.quads = Some(LowpolyQuadOptions::default()),
            _ => {
                let mut qo = LowpolyQuadOptions::default();
                if let Some(v) = q.get("maxAngle").or_else(|| q.get("max_angle")) {
                    if !matches!(v, JsonVal::Null) {
                        qo.max_angle = v.as_f64().unwrap_or(f64::NAN);
                    }
                }
                if let Some(v) = q.get("maxPlanarity").or_else(|| q.get("max_planarity")) {
                    if !matches!(v, JsonVal::Null) {
                        qo.max_planarity = v.as_f64().unwrap_or(f64::NAN);
                    }
                }
                opts.quads = Some(qo);
            }
        }
    }

    if let Some(uv) = root.get("uv") {
        match uv {
            JsonVal::Null | JsonVal::Bool(false) => opts.uv = None,
            JsonVal::Bool(true) => opts.uv = Some(LowpolyUvOptions::default()),
            _ => {
                let mut uo = LowpolyUvOptions::default();
                if let Some(ch) = uv.get("channel").and_then(JsonVal::as_str) {
                    uo.channel = parse_channel_name(ch).ok_or_else(|| {
                        lp_invalid(
                            "uv.channel is a valid corner channel name",
                            format!("{{\"channel\":{}}}", json_escape(ch)),
                        )
                    })?;
                }
                if let Some(v) = uv.get("resolution") {
                    let n = v.as_f64().unwrap_or(f64::NAN);
                    if !(n.is_finite() && n >= 0.0 && n.fract() == 0.0) {
                        return Err(lp_invalid(
                            "resolution is an integer in [1, 65536]",
                            format!("{{\"resolution\":{}}}", json_f64(n)),
                        ));
                    }
                    uo.resolution = n as usize;
                }
                if let Some(v) = uv.get("padding") {
                    if !matches!(v, JsonVal::Null) {
                        uo.padding = parse_padding_texels(v)?;
                    }
                }
                if let Some(v) = uv
                    .get("maxCharts")
                    .or_else(|| uv.get("max_charts"))
                    .and_then(JsonVal::as_f64)
                {
                    if v.is_finite() && v >= 1.0 {
                        uo.max_charts = v as usize;
                    }
                }
                if let Some(v) = uv
                    .get("maxDistortion")
                    .or_else(|| uv.get("max_distortion"))
                    .and_then(JsonVal::as_f64)
                {
                    uo.max_distortion = v;
                }
                if let Some(v) = uv
                    .get("maxNormalDeviation")
                    .or_else(|| uv.get("max_normal_deviation"))
                    .and_then(JsonVal::as_f64)
                {
                    uo.max_normal_deviation = v;
                }
                if let Some(m) = uv.get("method").and_then(JsonVal::as_str) {
                    uo.method = match m {
                        "lscm" => UnwrapMethod::Lscm,
                        "expmap" => UnwrapMethod::Expmap,
                        "rectify" => UnwrapMethod::Rectify,
                        other => {
                            return Err(lp_invalid(
                                "uv.method is 'lscm', 'expmap', or 'rectify'",
                                format!("{{\"method\":{}}}", json_escape(other)),
                            ));
                        }
                    };
                }
                if let Some(r) = uv.get("refine") {
                    uo.refine_slim = match r {
                        JsonVal::Bool(b) => *b,
                        JsonVal::String(s) if s == "slim" => true,
                        _ => false,
                    };
                }
                if let Some(b) = uv
                    .get("refineSlim")
                    .or_else(|| uv.get("refine_slim"))
                    .and_then(JsonVal::as_bool)
                {
                    uo.refine_slim = b;
                }
                if let Some(p) = uv.get("pack") {
                    if !matches!(p, JsonVal::Null) {
                        uo.pack = Some(parse_pack_params(p, uo.resolution, uo.padding)?);
                    }
                }
                opts.uv = Some(uo);
            }
        }
    }

    if let Some(tags) = root.get("tags") {
        if !matches!(tags, JsonVal::Null) {
            let group_prefix = tags
                .get("groupPrefix")
                .or_else(|| tags.get("group_prefix"))
                .and_then(JsonVal::as_str)
                .unwrap_or("")
                .to_string();
            let preserve_groups = tags
                .get("preserveGroups")
                .or_else(|| tags.get("preserve_groups"))
                .and_then(JsonVal::as_bool)
                .unwrap_or(false);
            opts.tags = Some(LowpolyTagsOptions {
                group_prefix,
                preserve_groups,
            });
        }
    }

    if let Some(roles) = root.get("roles") {
        if let Some(s) = roles.as_str() {
            opts.roles_form_only = s == "form";
        }
    }
    if let Some(b) = root
        .get("rolesFormOnly")
        .or_else(|| root.get("roles_form_only"))
        .and_then(JsonVal::as_bool)
    {
        opts.roles_form_only = b;
    }

    if let Some(v) = root.get("tolerance").and_then(JsonVal::as_f64) {
        opts.tolerance = v;
    }
    if let Some(v) = root
        .get("workBudget")
        .or_else(|| root.get("work_budget"))
        .and_then(JsonVal::as_f64)
    {
        opts.work_budget = v;
    }

    Ok(opts)
}

// ---- 1. PartSet & Interference C-ABI Exports ----------------------------------------------

/// Create an arena-managed `PartSet` from a live `EditMesh` handle and a JSON array of part tags.
/// Returns a non-zero handle on success, or `0` on error (inspect `mk_last_error_*`).
#[no_mangle]
pub extern "C" fn mk_part_set_create_from_mesh(
    mesh_handle: u64,
    tags_json_ptr: u32,
    tags_json_len: u32,
) -> u64 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        let bytes = unsafe { read_bytes(tags_json_ptr, tags_json_len) };
        let tags_str = match read_utf8_slice(bytes, "tags") {
            Ok(s) => s,
            Err(err) => {
                rt.set_error(err);
                return 0;
            }
        };
        let tags = match parse_string_array_json(tags_str) {
            Ok(t) => t,
            Err(reason) => {
                rt.set_error(KernelError::invalid_value("tags", reason));
                return 0;
            }
        };
        let Some(mesh) = rt.meshes.get(Handle(mesh_handle)) else {
            rt.set_error(KernelError::invalid_handle());
            return 0;
        };
        let part_set = PartSet::from_edit_mesh(mesh, &tags);
        PART_SETS.with(|arena| arena.borrow_mut().insert(part_set).0)
    })
}

/// Create an arena-managed `PartSet` from a binary soup packet (supporting multi-session `Rig` parts).
/// Returns a non-zero handle on success, or `0` on error (inspect `mk_last_error_*`).
#[no_mangle]
pub extern "C" fn mk_part_set_create_from_soups(payload_ptr: u32, payload_len: u32) -> u64 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let inputs = match decode_part_soups_packet(raw) {
            Ok(v) => v,
            Err(err) => {
                rt.set_error(err);
                return 0;
            }
        };
        let part_set = PartSet::from_soups(&inputs);
        PART_SETS.with(|arena| arena.borrow_mut().insert(part_set).0)
    })
}

/// Free a previously created `PartSet` handle. Returns `0` if freed, `-1` if invalid.
#[no_mangle]
pub extern "C" fn mk_part_set_free(handle: u64) -> i32 {
    PART_SETS.with(|arena| {
        if arena.borrow_mut().remove(Handle(handle)).is_some() {
            0
        } else {
            -1
        }
    })
}

/// Test every part pair of a `PartSet` at one pose (`f64[12 * N]` + JSON `{contacts, options}`).
/// Writes JSON `PoseReport` into `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_interference_test_pose(
    part_set_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let mut r = BinReader::new(raw);
        let tf_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
        let json_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
        let mut transforms = Vec::with_capacity(tf_count);
        for _ in 0..tf_count {
            transforms.push(r.affine().ok_or_else(|| malformed("payload"))?);
        }
        let json_bytes = r.take(json_len).ok_or_else(|| malformed("payload"))?;
        let json_str = read_utf8_slice(json_bytes, "options")?;
        let (contacts, options) = if json_str.trim().is_empty() {
            (Vec::new(), PoseOptions::default())
        } else {
            let root = parse_json(json_str)
                .map_err(|e| KernelError::invalid_value("options", e))?;
            let contacts = match root.get("contacts") {
                None | Some(JsonVal::Null) => Vec::new(),
                Some(v) => parse_designed_contacts(v)
                    .map_err(|e| KernelError::invalid_value("contacts", e))?,
            };
            let options = parse_pose_options(&root)
                .map_err(|e| KernelError::invalid_value("options", e))?;
            (contacts, options)
        };
        let blob = PART_SETS.with(|arena| -> Result<Vec<u8>, KernelError> {
            let arena = arena.borrow();
            let set = arena
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let report = test_pose(set, &transforms, &contacts, &options);
            Ok(serialize_pose_report(&report).into_bytes())
        })?;
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Exact interference test between parts `a_idx` and `b_idx` in a `PartSet`.
/// Writes JSON `PairInterferenceResult | null` into `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_interference_pair(
    part_set_handle: u64,
    a_idx: u32,
    b_idx: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let mut r = BinReader::new(raw);
        let has_relative = r.u32().ok_or_else(|| malformed("payload"))? != 0;
        let json_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
        let tf_a = r.affine().ok_or_else(|| malformed("payload"))?;
        let tf_b = r.affine().ok_or_else(|| malformed("payload"))?;
        let relative = if has_relative {
            Some(r.affine().ok_or_else(|| malformed("payload"))?)
        } else {
            None
        };
        let json_bytes = r.take(json_len).ok_or_else(|| malformed("payload"))?;
        let json_str = read_utf8_slice(json_bytes, "options")?;
        let options = parse_pair_options(json_str, relative)
            .map_err(|e| KernelError::invalid_value("options", e))?;

        let blob = PART_SETS.with(|arena| -> Result<Vec<u8>, KernelError> {
            let arena = arena.borrow();
            let set = arena
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let a = set
                .get(a_idx as usize)
                .ok_or_else(|| KernelError::invalid_value("aIdx", "part index out of range"))?;
            let b = set
                .get(b_idx as usize)
                .ok_or_else(|| KernelError::invalid_value("bIdx", "part index out of range"))?;
            let json = match pair_interference(a, &tf_a, b, &tf_b, &options) {
                Some(hit) => serialize_pair_result(&hit),
                None => "null".to_string(),
            };
            Ok(json.into_bytes())
        })?;
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Smallest surface distance between parts `a_idx` and `b_idx` in a `PartSet` up to `limit`.
/// Writes JSON `PartDistanceResult | null` into `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_interference_pair_distance(
    part_set_handle: u64,
    a_idx: u32,
    b_idx: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        let mut r = BinReader::new(raw);
        let has_relative = r.u8().ok_or_else(|| malformed("payload"))? != 0;
        let disjoint = r.u8().ok_or_else(|| malformed("payload"))? != 0;
        let _pad = r.take(6).ok_or_else(|| malformed("payload"))?;
        let tf_a = r.affine().ok_or_else(|| malformed("payload"))?;
        let tf_b = r.affine().ok_or_else(|| malformed("payload"))?;
        let limit = r.f64().ok_or_else(|| malformed("payload"))?;
        let enough = r.f64().ok_or_else(|| malformed("payload"))?;
        let relative = if has_relative {
            Some(r.affine().ok_or_else(|| malformed("payload"))?)
        } else {
            None
        };

        let blob = PART_SETS.with(|arena| -> Result<Vec<u8>, KernelError> {
            let arena = arena.borrow();
            let set = arena
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let a = set
                .get(a_idx as usize)
                .ok_or_else(|| KernelError::invalid_value("aIdx", "part index out of range"))?;
            let b = set
                .get(b_idx as usize)
                .ok_or_else(|| KernelError::invalid_value("bIdx", "part index out of range"))?;
            let res = part_distance_opts(a, &tf_a, b, &tf_b, limit, enough, disjoint, relative);
            Ok(serialize_part_distance(res).into_bytes())
        })?;
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Closest surface point on part `idx` (rest space) to `(px, py, pz)`.
/// Writes JSON `ClosestPointResult | null` into `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_interference_closest_point(
    part_set_handle: u64,
    idx: u32,
    px: f64,
    py: f64,
    pz: f64,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let blob = PART_SETS.with(|arena| -> Result<Vec<u8>, KernelError> {
            let arena = arena.borrow();
            let set = arena
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let part = set
                .get(idx as usize)
                .ok_or_else(|| KernelError::invalid_value("idx", "part index out of range"))?;
            let res = closest_point(part, [px, py, pz]);
            Ok(serialize_closest_point(res).into_bytes())
        })?;
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Approximately closest pair of surface points between parts `a_idx` and `b_idx` in rest space.
/// Writes JSON `ClosestPairResult | null` into `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_interference_closest_pair(
    part_set_handle: u64,
    a_idx: u32,
    b_idx: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let blob = PART_SETS.with(|arena| -> Result<Vec<u8>, KernelError> {
            let arena = arena.borrow();
            let set = arena
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let a = set
                .get(a_idx as usize)
                .ok_or_else(|| KernelError::invalid_value("aIdx", "part index out of range"))?;
            let b = set
                .get(b_idx as usize)
                .ok_or_else(|| KernelError::invalid_value("bIdx", "part index out of range"))?;
            let res = closest_pair(a, b);
            Ok(serialize_closest_pair(res).into_bytes())
        })?;
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Validate declared assembly contacts on a live `EditMesh` handle.
/// Input payload: UTF-8 JSON `{ "contacts": [...], "tolerance"?: number }`.
/// Writes JSON `ContactValidationReport` into `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_validate_contacts(
    mesh_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_bytes(payload_ptr, payload_len) };
        let json_str = read_utf8_slice(bytes, "payload")?;
        let (contacts, tolerance) = if json_str.trim().is_empty() {
            (Vec::new(), DEFAULT_INTERFERENCE_TOLERANCE)
        } else {
            let root = parse_json(json_str)
                .map_err(|e| KernelError::invalid_value("payload", e))?;
            let contacts = match root.get("contacts") {
                None | Some(JsonVal::Null) => Vec::new(),
                Some(v) => parse_designed_contacts(v)
                    .map_err(|e| KernelError::invalid_value("contacts", e))?,
            };
            let tolerance = match root.get("tolerance") {
                None | Some(JsonVal::Null) => DEFAULT_INTERFERENCE_TOLERANCE,
                Some(v) => v
                    .as_f64()
                    .ok_or_else(|| KernelError::invalid_value("tolerance", "must be a number"))?,
            };
            (contacts, tolerance)
        };
        let blob = {
            let mesh = rt.mesh(mesh_handle)?;
            let report = validate_contacts(mesh, &contacts, tolerance);
            serialize_contact_report(&report).into_bytes()
        };
        rt.last_blob = blob;
        Ok(0)
    })
}

// ---- 2. Surface Deviation C-ABI Exports ---------------------------------------------------

/// Two-sided unsigned Hausdorff distance and one-sided signed deviation (subject against reference)
/// directly on two live `EditMesh` handles. Writes JSON `SurfaceDeviation` into `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_surface_deviation(ref_mesh_handle: u64, subj_mesh_handle: u64) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let blob = {
            let ref_mesh = rt.mesh(ref_mesh_handle)?;
            let subj_mesh = rt.mesh(subj_mesh_handle)?;
            let ref_soup = extract_tri_soup(ref_mesh, None);
            let subj_soup = extract_tri_soup(subj_mesh, None);
            let dev = surface_deviation(
                &ref_soup.pos,
                &ref_soup.tris,
                &subj_soup.pos,
                &subj_soup.tris,
            );
            serialize_surface_deviation(&dev).into_bytes()
        };
        rt.last_blob = blob;
        Ok(0)
    })
}

/// Two-sided unsigned Hausdorff distance and one-sided signed deviation on standalone triangle soups.
/// Writes JSON `SurfaceDeviation` into `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_soup_surface_deviation(payload_ptr: u32, payload_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { read_bytes(payload_ptr, payload_len) };
        rt.last_blob = run_soup_surface_deviation(raw)?;
        Ok(0)
    })
}

// ---- 3. Shut-Lines C-ABI Export -----------------------------------------------------------

/// Measure DTS shut-lines and inter-part clearance rows on a live `EditMesh` handle.
/// Returns `0` with `ShutLineReport` (+ `seamPoints`) JSON in `rt.last_blob`,
/// or `1` with `BevelError` JSON in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_mesh_shut_lines(
    mesh_handle: u64,
    options_ptr: u32,
    options_len: u32,
    breaks_ptr: u32,
    breaks_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let opt_bytes = unsafe { read_bytes(options_ptr, options_len) };
        let brk_bytes = unsafe { read_bytes(breaks_ptr, breaks_len) };
        let opt_str = read_utf8_slice(opt_bytes, "options")?;
        let brk_str = read_utf8_slice(brk_bytes, "breaks")?;

        let options = match ShutLineOptions::from_json(opt_str) {
            Ok(o) => o,
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                return Ok(1);
            }
        };
        let breaks = match PreResolvedBreak::vec_from_json(brk_str) {
            Ok(b) => b,
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                return Ok(1);
            }
        };

        let outcome = {
            let mesh = rt.mesh(mesh_handle)?;
            measure_shut_lines(mesh, &options, &breaks)
        };
        match outcome {
            Ok(report) => {
                rt.last_blob = report.to_json_with_seams().into_bytes();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                Ok(1)
            }
        }
    })
}

// ---- 4. Watertight & Coverage C-ABI Export ------------------------------------------------

/// Run watertightness classification and optional reference coverage on a live `EditMesh` handle.
/// When `ref_mesh_handle != 0`, borrows the reference `&EditMesh` directly (zero copy).
/// Otherwise, if `ref_fxem_len > 0`, decodes FXEM snapshot bytes in Rust.
/// Returns `0` with `WatertightOutcome` JSON in `rt.last_blob`, or `1` with `BevelError` JSON.
#[no_mangle]
pub extern "C" fn mk_mesh_watertight(
    mesh_handle: u64,
    open_edges_ptr: u32,
    open_edges_len: u32,
    options_ptr: u32,
    options_len: u32,
    ref_mesh_handle: u64,
    ref_fxem_ptr: u32,
    ref_fxem_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let open_edges = unsafe { read_i32_slice(open_edges_ptr, open_edges_len) };
        let opt_bytes = unsafe { read_bytes(options_ptr, options_len) };
        let opt_str = read_utf8_slice(opt_bytes, "options")?;
        let options = match WatertightOptions::from_json(opt_str) {
            Ok(o) => o,
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                return Ok(1);
            }
        };

        let decoded_ref: Option<EditMesh> = if ref_mesh_handle == 0 && ref_fxem_len > 0 {
            let fxem_bytes = unsafe { read_bytes(ref_fxem_ptr, ref_fxem_len) };
            match decode_fxem(fxem_bytes) {
                Ok(m) => Some(m),
                Err(be) => {
                    rt.last_blob = serialize_bevel_err(&be);
                    return Ok(1);
                }
            }
        } else {
            None
        };

        let outcome = {
            let mesh = rt.mesh(mesh_handle)?;
            let ref_mesh: Option<&EditMesh> = if ref_mesh_handle != 0 {
                Some(rt.mesh(ref_mesh_handle)?)
            } else {
                decoded_ref.as_ref()
            };
            check_watertight(mesh, open_edges, &options, ref_mesh)
        };
        match outcome {
            Ok(res) => {
                rt.last_blob = res.to_json().into_bytes();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                Ok(1)
            }
        }
    })
}

// ---- 5. Full Lowpoly C-ABI Export ---------------------------------------------------------

/// Run the full-contract lowpoly pipeline in-place on a live `EditMesh` handle.
/// Returns `0` with `LowpolyFullReport` JSON in `rt.last_blob`, or `1` with `BevelError` JSON.
#[no_mangle]
pub extern "C" fn mk_mesh_lowpoly_full(
    mesh_handle: u64,
    faces_ptr: u32,
    faces_len: u32,
    options_ptr: u32,
    options_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let faces = unsafe { read_i32_slice(faces_ptr, faces_len) }.to_vec();
        let opt_bytes = unsafe { read_bytes(options_ptr, options_len) };
        let opt_str = read_utf8_slice(opt_bytes, "options")?;
        let options = match parse_lowpoly_options_json(opt_str) {
            Ok(o) => o,
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                return Ok(1);
            }
        };

        let outcome = {
            let mesh = rt.mesh_mut(mesh_handle)?;
            lowpoly_full(mesh, &faces, &options)
        };
        match outcome {
            Ok(report) => {
                rt.last_blob = report.to_json().into_bytes();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_err(&be);
                Ok(1)
            }
        }
    })
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_modeling_kernel::ops::primitives::{append_box, Attribution};
    use forgeax_modeling_kernel::query::interference::IDENTITY;

    fn make_box_mesh(lo: [f64; 3], hi: [f64; 3], tag: Option<&str>) -> EditMesh {
        let mut mesh = EditMesh::new();
        let size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
        let center = [
            (lo[0] + hi[0]) * 0.5,
            (lo[1] + hi[1]) * 0.5,
            (lo[2] + hi[2]) * 0.5,
        ];
        let tag_id = tag.map_or(-1, |t| mesh.tag_index(t, true));
        append_box(
            &mut mesh,
            size,
            [1, 1, 1],
            center,
            Attribution {
                label: 0,
                material: 0,
                tag: tag_id,
            },
        )
        .unwrap();
        mesh
    }

    fn box_soup(lo: [f64; 3], hi: [f64; 3]) -> (Vec<f64>, Vec<u32>) {
        let mut pos = Vec::with_capacity(24);
        for i in 0..8 {
            pos.push(if (i & 1) != 0 { hi[0] } else { lo[0] });
            pos.push(if (i & 2) != 0 { hi[1] } else { lo[1] });
            pos.push(if (i & 4) != 0 { hi[2] } else { lo[2] });
        }
        let quads: [[u32; 4]; 6] = [
            [0, 2, 3, 1],
            [4, 5, 7, 6],
            [0, 1, 5, 4],
            [2, 6, 7, 3],
            [0, 4, 6, 2],
            [1, 3, 7, 5],
        ];
        let mut tris = Vec::with_capacity(36);
        for [a, b, c, d] in quads {
            tris.extend_from_slice(&[a, b, c, a, c, d]);
        }
        (pos, tris)
    }

    #[test]
    fn soup_surface_deviation_packet_round_trips_and_validates_bounds() {
        let (rp, rt) = box_soup([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
        let (sp, st) = box_soup([-0.45, -0.45, -0.45], [0.45, 0.45, 0.45]);
        let mut pkt = Vec::new();
        pkt.extend_from_slice(&(rp.len() as u32).to_le_bytes());
        pkt.extend_from_slice(&(rt.len() as u32).to_le_bytes());
        pkt.extend_from_slice(&(sp.len() as u32).to_le_bytes());
        pkt.extend_from_slice(&(st.len() as u32).to_le_bytes());
        for &v in &rp {
            pkt.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &sp {
            pkt.extend_from_slice(&v.to_le_bytes());
        }
        for &t in &rt {
            pkt.extend_from_slice(&t.to_le_bytes());
        }
        for &t in &st {
            pkt.extend_from_slice(&t.to_le_bytes());
        }
        let blob = run_soup_surface_deviation(&pkt).unwrap();
        let text = std::str::from_utf8(&blob).unwrap();
        let val = parse_json(text).unwrap();
        let in_max = val
            .get("signed")
            .and_then(|s| s.get("inside"))
            .and_then(|i| i.get("max"))
            .and_then(JsonVal::as_f64)
            .unwrap();
        assert!((in_max - 0.05).abs() < 1e-12);

        // Out-of-bounds index rejected cleanly
        let mut bad = pkt.clone();
        let idx_off = 16 + (rp.len() + sp.len()) * 8;
        bad[idx_off..idx_off + 4].copy_from_slice(&999u32.to_le_bytes());
        assert!(run_soup_surface_deviation(&bad).is_err());
    }

    #[test]
    fn part_soups_packet_and_pose_serialization_round_trip() {
        let (p0, t0) = box_soup([0.0, 0.0, 0.0], [1.0, 1.0, 1.0]);
        let (p1, t1) = box_soup([0.8, 0.0, 0.0], [1.8, 1.0, 1.0]);
        let mut pkt = Vec::new();
        pkt.extend_from_slice(&2u32.to_le_bytes());
        for (name, pos, tris) in [("a", &p0, &t0), ("b", &p1, &t1)] {
            pkt.extend_from_slice(&(name.len() as u32).to_le_bytes());
            pkt.extend_from_slice(name.as_bytes());
            pkt.push(1u8); // closed
            pkt.extend_from_slice(&(pos.len() as u32).to_le_bytes());
            for &v in pos {
                pkt.extend_from_slice(&v.to_le_bytes());
            }
            pkt.extend_from_slice(&(tris.len() as u32).to_le_bytes());
            for &ti in tris {
                pkt.extend_from_slice(&ti.to_le_bytes());
            }
            pkt.extend_from_slice(&0u32.to_le_bytes()); // tri_face_len
        }
        let inputs = decode_part_soups_packet(&pkt).unwrap();
        let set = PartSet::from_soups(&inputs);
        assert_eq!(set.len(), 2);

        let report = test_pose(&set, &[IDENTITY, IDENTITY], &[], &PoseOptions::default());
        let json = serialize_pose_report(&report);
        let parsed = parse_json(&json).unwrap();
        assert_eq!(parsed.get("pass").and_then(JsonVal::as_bool), Some(false));
        assert_eq!(
            parsed.get("confirmed").and_then(JsonVal::as_f64),
            Some(1.0)
        );
    }

    #[test]
    fn lowpoly_options_json_parses_all_fields_and_rejects_bad_values() {
        let json = r#"{
            "union": { "mode": "voxel", "voxelSize": 0.05 },
            "targetFaces": 120,
            "hardAngle": 35,
            "maxError": 0.01,
            "silhouette": { "eyes": [[1, 2, 3]], "weight": 2.5 },
            "slivers": 0.002,
            "quads": { "maxAngle": 12, "maxPlanarity": 0.015 },
            "uv": {
                "channel": "uv1",
                "resolution": 512,
                "padding": { "mips": 2 },
                "method": "rectify",
                "refine": "slim",
                "pack": { "method": "raster", "orient": "worldUp", "stack": "mirrored", "rotate": { "step": 45 } }
            },
            "tags": { "groupPrefix": "bake:", "preserveGroups": true },
            "roles": "form",
            "tolerance": 1e-4,
            "workBudget": 1000000
        }"#;
        let opts = parse_lowpoly_options_json(json).unwrap();
        assert_eq!(opts.union.mode, LowpolyUnionMode::Voxel);
        assert_eq!(opts.union.voxel_size, Some(0.05));
        assert_eq!(opts.target_faces, 120);
        assert_eq!(opts.hard_angle, 35.0);
        assert_eq!(opts.max_error, Some(0.01));
        assert_eq!(opts.silhouette_eyes, vec![[1.0, 2.0, 3.0]]);
        assert_eq!(opts.silhouette_weight, Some(2.5));
        assert_eq!(opts.slivers, Some(0.002));
        assert_eq!(opts.quads.unwrap().max_angle, 12.0);
        let uv = opts.uv.unwrap();
        assert_eq!(uv.channel, CornerChannelKind::Uv1);
        assert_eq!(uv.resolution, 512);
        assert_eq!(uv.padding, 8);
        assert_eq!(uv.method, UnwrapMethod::Rectify);
        assert!(uv.refine_slim);
        let pack = uv.pack.unwrap();
        assert_eq!(pack.method, PackMethod::Raster);
        assert_eq!(pack.orient, PackOrient::WorldUp);
        assert_eq!(pack.stack, PackStack::Mirrored);
        assert_eq!(pack.rotate_step, 45);
        assert!(opts.roles_form_only);
        assert_eq!(opts.tags.unwrap().group_prefix, "bake:");

        // quads: false disables quads
        let no_quads = parse_lowpoly_options_json(r#"{"quads":false,"targetFaces":12}"#).unwrap();
        assert!(no_quads.quads.is_none());

        // non-integer targetFaces fails cleanly
        let err = parse_lowpoly_options_json(r#"{"targetFaces":12.5}"#).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
    }

    #[test]
    fn shut_lines_watertight_and_lowpoly_kernel_integration() {
        // Closed box watertight check
        let mesh = make_box_mesh([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], Some("part:body"));
        let opts = WatertightOptions::from_json("{}").unwrap();
        let wt = check_watertight(&mesh, &[], &opts, None).unwrap();
        let wt_json = wt.to_json();
        assert!(wt_json.contains("\"chains\":[]"));

        // Shut lines empty table -> BevelError
        let sl_opts = ShutLineOptions::from_json(r#"{"table":[]}"#).unwrap();
        let sl_err = measure_shut_lines(&mesh, &sl_opts, &[]).unwrap_err();
        let err_json = String::from_utf8(serialize_bevel_err(&sl_err)).unwrap();
        assert!(err_json.contains("\"code\":\"model-invalid-argument\""));
        assert!(err_json.contains("\"message\":"));
        assert!(err_json.contains("\"expected\":"));

        // Lowpoly full on closed box
        let mut lp_mesh = make_box_mesh([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], None);
        let faces = lp_mesh.faces();
        let lp_opts = parse_lowpoly_options_json(r#"{"targetFaces":12}"#).unwrap();
        let lp_rep = lowpoly_full(&mut lp_mesh, &faces, &lp_opts).unwrap();
        let lp_json = lp_rep.to_json();
        assert!(lp_json.contains("\"lowpoly\":"));
        assert!(lp_json.contains("\"detail\":"));
    }

    #[test]
    fn interference_and_contacts_serializers_handle_infinity_and_null() {
        let mut mesh = make_box_mesh([0.0, 0.0, 0.0], [1.0, 1.0, 1.0], Some("part_a"));
        let tid_b = mesh.tag_index("part_b", true);
        append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [2.5, 0.5, 0.5],
            Attribution {
                label: 0,
                material: 0,
                tag: tid_b,
            },
        )
        .unwrap();

        let set = PartSet::from_edit_mesh(&mesh, &["part_a".to_string(), "part_b".to_string()]);
        assert_eq!(set.len(), 2);

        // Pair interference: separated -> None
        let pi = pair_interference(
            &set.parts[0],
            &IDENTITY,
            &set.parts[1],
            &IDENTITY,
            &PairInterferenceOptions::default(),
        );
        assert!(pi.is_none());

        // Distance within limit -> 1.0; beyond limit -> None
        let d_hit = part_distance_opts(&set.parts[0], &IDENTITY, &set.parts[1], &IDENTITY, 2.0, 0.0, false, None);
        assert!((d_hit.unwrap().distance - 1.0).abs() < 1e-12);
        let d_json = serialize_part_distance(d_hit);
        assert!(d_json.contains("\"distance\":1"));
        assert_eq!(serialize_part_distance(None), "null");

        // Closest point & closest pair
        let cp = closest_point(&set.parts[0], [1.5, 0.5, 0.5]);
        let cp_json = serialize_closest_point(cp);
        let cp_val = parse_json(&cp_json).unwrap();
        assert!((cp_val.get("distance").and_then(JsonVal::as_f64).unwrap() - 0.5).abs() < 1e-12);

        let cpair = closest_pair(&set.parts[0], &set.parts[1]);
        let cpair_json = serialize_closest_pair(cpair);
        let cpair_val = parse_json(&cpair_json).unwrap();
        assert!((cpair_val.get("distance").and_then(JsonVal::as_f64).unwrap() - 1.0).abs() < 1e-12);

        // Contact validation with fit gap far apart -> distance serialized as "Infinity"
        let contacts = vec![DesignedContact {
            parts: ["part_a".to_string(), "part_b".to_string()],
            kind: ContactKind::Fit,
            tolerance: None,
            gap: Some([0.0, 0.005]),
        }];
        let crep = validate_contacts(&mesh, &contacts, DEFAULT_INTERFERENCE_TOLERANCE);
        let crep_json = serialize_contact_report(&crep);
        assert!(crep_json.contains("\"status\":\"mismatch\""));
        assert!(crep_json.contains("\"distance\":\"Infinity\""));

        // Unknown part status
        let unknown = validate_contacts(
            &mesh,
            &[DesignedContact {
                parts: ["part_a".to_string(), "missing".to_string()],
                kind: ContactKind::Seat,
                tolerance: None,
                gap: None,
            }],
            DEFAULT_INTERFERENCE_TOLERANCE,
        );
        let unknown_json = serialize_contact_report(&unknown);
        assert!(unknown_json.contains("\"status\":\"unknown-part\""));
    }

    #[test]
    fn part_set_arena_and_watertight_fxem_reference_round_trip() {
        use forgeax_modeling_kernel::uv::fxem::{encode_fxem, FxemNames};

        // Test PART_SETS arena insert/free directly
        let mesh = make_box_mesh([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], Some("part:a"));
        let set = PartSet::from_edit_mesh(&mesh, &["part:a".to_string()]);
        let h = PART_SETS.with(|arena| arena.borrow_mut().insert(set).0);
        assert_ne!(h, 0);
        assert_eq!(mk_part_set_free(h), 0);
        assert_eq!(mk_part_set_free(h), -1);

        // Test FXEM reference decode path for check_watertight
        let fxem_bytes = encode_fxem(&mesh, &FxemNames::from_mesh(&mesh));
        let decoded_ref = decode_fxem(&fxem_bytes).unwrap();
        let wt_opts = WatertightOptions::from_json(
            r#"{"reference":{"tolerance":0.01,"spacing":0.25}}"#,
        )
        .unwrap();
        let outcome = check_watertight(&mesh, &[], &wt_opts, Some(&decoded_ref)).unwrap();
        let json = outcome.to_json();
        assert!(json.contains("\"coverage\":"));
        assert!(json.contains("\"uncovered\":0"));
    }

    #[test]
    fn shut_lines_zone_c_serializes_null_symmetry_for_ts_revival() {
        let mut mesh = make_box_mesh([0.0, 0.0, 0.0], [1.0, 1.0, 1.0], Some("panel_a"));
        let tid_b = mesh.tag_index("panel_b", true);
        append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [1.5035, 0.5, 0.5],
            Attribution {
                label: 0,
                material: 0,
                tag: tid_b,
            },
        )
        .unwrap();
        let opts = ShutLineOptions::from_json(
            r#"{"table":[{"id":"seam_c","parts":["panel_a","panel_b"],"zone":"C"}]}"#,
        )
        .unwrap();
        let report = measure_shut_lines(&mesh, &opts, &[]).unwrap();
        let json = report.to_json_with_seams();
        assert!(json.contains("\"zone\":\"C\""));
        assert!(json.contains("\"symmetry\":null"));
        assert!(json.contains("\"seamPoints\":"));
    }
}
