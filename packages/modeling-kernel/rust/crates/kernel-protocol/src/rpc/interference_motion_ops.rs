//! Platform-independent binary RPC adapters for `PartSet` motion bounds, BVH raycast /
//! wall-thickness queries, broadphase overlap, posed contact groups, and batch scan-path
//! evaluation (`rpc.interf.*`).

use std::fmt::Write as _;

use forgeax_modeling_kernel::arena::Handle;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::query::interference::{
    part_approach_travel, part_exit_distance, part_nearest_distance, part_ray_hit,
    part_set_overlapping_pairs, part_set_part_groups, part_set_scan_interval_keep,
    part_set_scan_path_samples, part_set_test_pose, part_wall_thickness, Affine, ContactKind,
    DesignedContact, FitCheck, InterferenceBasis, InterferenceReason, InterferenceStatus,
    JointTurn, MotionBound, PairInterferenceResult, PartGroupsResult, PartRayHit, PoseOptions,
    PosePairOverride, PoseReport, ScanIntervalItem, ScanIntervalKeepOptions, ScanPairState,
    ScanPathSamplesOptions, ScanPathSamplesResult, ScanSampleInput,
};
use forgeax_modeling_kernel::query::motion_space::{
    fxem_directed_hausdorff, occupy_poses_checked, overlap_sorted, MotionOccupyError,
};

use crate::rpc::pack_rpc_reply;
use crate::wire::BinReader as WireReader;
use crate::ProtocolRuntime;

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

    fn vec3(&mut self) -> Option<[f64; 3]> {
        Some([self.f64()?, self.f64()?, self.f64()?])
    }

    fn affine(&mut self) -> Option<Affine> {
        let mut out = [0.0f64; 12];
        for slot in &mut out {
            *slot = self.f64()?;
        }
        Some(out)
    }

    fn pose_override(&mut self) -> Option<PosePairOverride> {
        let a = self.u32()? as usize;
        let b = self.u32()? as usize;
        let relative = self.affine()?;
        Some(PosePairOverride { a, b, relative })
    }

    fn motion_bound(&mut self) -> Option<MotionBound> {
        let linear = self.f64()?;
        let turn_count = self.u32()? as usize;
        let _pad = self.u32()?;
        let mut turns = Vec::with_capacity(turn_count);
        for _ in 0..turn_count {
            let has_axis = self.u32()? != 0;
            let _tpad = self.u32()?;
            let angle = self.f64()?;
            let origin = self.vec3()?;
            let axis_raw = self.vec3()?;
            turns.push(JointTurn {
                angle,
                origin,
                axis: if has_axis { Some(axis_raw) } else { None },
            });
        }
        Some(MotionBound { linear, turns })
    }
}

// ---- Minimal Self-Contained JSON Parser & Formatter ---------------------------------------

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
            Some(ch) => Err(format!("unexpected byte 0x{ch:02x} at offset {}", self.pos)),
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
        let s =
            std::str::from_utf8(slice).map_err(|_| "invalid UTF-8 in \\u escape".to_string())?;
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

fn fmt_usize_array(vals: &[usize]) -> String {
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

// ---- Decoders & Serializers ---------------------------------------------------------------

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
            Some(v) => Some(
                v.as_f64()
                    .ok_or_else(|| "contact.tolerance must be a number".to_string())?,
            ),
        };
        let gap = match item.get("gap") {
            None | Some(JsonVal::Null) => None,
            Some(JsonVal::Array(g)) if g.len() == 2 => {
                let lo = g[0]
                    .as_f64()
                    .ok_or_else(|| "contact.gap[0] must be a number".to_string())?;
                let hi = g[1]
                    .as_f64()
                    .ok_or_else(|| "contact.gap[1] must be a number".to_string())?;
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

fn serialize_ray_hit(hit: Option<PartRayHit>) -> String {
    match hit {
        Some(h) => format!(
            "{{\"t\":{},\"triangle\":{},\"face\":{}}}",
            json_f64(h.t),
            h.triangle,
            h.face
        ),
        None => "null".to_string(),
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

fn serialize_part_groups(res: &PartGroupsResult) -> String {
    let mut nearest_items = Vec::with_capacity(res.nearest.len());
    for (&part_idx, link) in &res.nearest {
        nearest_items.push(format!(
            "[{},{{\"part\":{},\"distance\":{}}}]",
            part_idx,
            link.part,
            json_f64(link.distance)
        ));
    }
    let mut touching_items = Vec::with_capacity(res.touching.len());
    for &[a, b] in &res.touching {
        touching_items.push(format!("[{a},{b}]"));
    }
    format!(
        "{{\"group\":{},\"nearest\":[{}],\"touching\":[{}]}}",
        fmt_usize_array(&res.group),
        nearest_items.join(","),
        touching_items.join(","),
    )
}

fn serialize_scan_path_samples(res: &ScanPathSamplesResult) -> String {
    let mut entries = Vec::with_capacity(res.entries.len());
    for e in &res.entries {
        let hit_json = match &e.hit {
            Some(h) => serialize_pair_result(h),
            None => "null".to_string(),
        };
        entries.push(format!(
            "{{\"sampleIndex\":{},\"pairIndex\":{},\"u\":{},\"hit\":{},\"distance\":{}}}",
            e.sample_index,
            e.pair_index,
            json_f64(e.u),
            hit_json,
            json_f64(e.distance),
        ));
    }
    let mut summaries = Vec::with_capacity(res.summaries.len());
    for s in &res.summaries {
        let mut row = format!(
            "{{\"u\":{},\"confirmed\":{},\"candidates\":{},\"designed\":{}",
            json_f64(s.u),
            s.confirmed,
            s.candidates,
            s.designed,
        );
        if let Some(c) = s.clearances {
            let _ = write!(row, ",\"clearances\":{c}");
        }
        row.push('}');
        summaries.push(row);
    }
    let mut states = Vec::with_capacity(res.pair_states.len());
    for st in &res.pair_states {
        states.push(format!(
            "{{\"firstUnder\":{},\"smallest\":{}}}",
            json_f64(st.first_under),
            json_f64(st.smallest),
        ));
    }
    let keeps: Vec<String> = res
        .interval_keep
        .iter()
        .map(|v| fmt_usize_array(v))
        .collect();
    format!(
        "{{\"entries\":[{}],\"summaries\":[{}],\"pairStates\":[{}],\"intervalKeep\":[{}]}}",
        entries.join(","),
        summaries.join(","),
        states.join(","),
        keeps.join(","),
    )
}

fn read_u64_keys_from_f64_bytes(
    raw: &[u8],
    count: usize,
    field: &'static str,
) -> Result<Vec<u64>, KernelError> {
    let byte_len = count
        .checked_mul(8)
        .ok_or_else(|| KernelError::invalid_value(field, "byte length overflow"))?;
    if raw.len() != byte_len {
        return Err(malformed(field));
    }
    let mut out = Vec::with_capacity(count);
    for ch in raw.chunks_exact(8) {
        let v = f64::from_le_bytes([ch[0], ch[1], ch[2], ch[3], ch[4], ch[5], ch[6], ch[7]]);
        if !v.is_finite() || v < 0.0 {
            return Err(KernelError::invalid_value(
                field,
                "cell key must be a non-negative finite number",
            ));
        }
        out.push(v as u64);
    }
    Ok(out)
}

#[inline(never)]
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    submethod: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match submethod {
        "nearest_distance" => {
            let mut r = WireReader::new(payload);
            let part_set_handle = r.read_u64()?;
            let part_idx = r.read_u32()? as usize;
            let pt = r.read_vec3()?;
            let set = rt
                .part_sets
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let dist = part_nearest_distance(set, part_idx, pt)
                .ok_or_else(|| KernelError::invalid_value("partIdx", "part index out of range"))?;
            Ok(dist.to_le_bytes().to_vec())
        }
        "ray_hit" => {
            let mut r = WireReader::new(payload);
            let part_set_handle = r.read_u64()?;
            let part_idx = r.read_u32()? as usize;
            let origin = r.read_vec3()?;
            let dir = r.read_vec3()?;
            let max_t = r.read_f64()?;
            let set = rt
                .part_sets
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            if part_idx >= set.len() {
                return Err(KernelError::invalid_value(
                    "partIdx",
                    "part index out of range",
                ));
            }
            let hit = part_ray_hit(set, part_idx, origin, dir, max_t);
            Ok(serialize_ray_hit(hit).into_bytes())
        }
        "exit_distance" => {
            let mut r = WireReader::new(payload);
            let part_set_handle = r.read_u64()?;
            let part_idx = r.read_u32()? as usize;
            let origin = r.read_vec3()?;
            let dir = r.read_vec3()?;
            let set = rt
                .part_sets
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let dist = part_exit_distance(set, part_idx, origin, dir)
                .ok_or_else(|| KernelError::invalid_value("partIdx", "part index out of range"))?;
            Ok(dist.to_le_bytes().to_vec())
        }
        "wall_thickness" => {
            let mut r = WireReader::new(payload);
            let part_set_handle = r.read_u64()?;
            let part_idx = r.read_u32()? as usize;
            let node_idx = r.read_i32()?;
            let node = if node_idx < 0 {
                None
            } else {
                Some(node_idx as usize)
            };
            let set = rt
                .part_sets
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let thickness = part_wall_thickness(set, part_idx, node)
                .ok_or_else(|| KernelError::invalid_value("partIdx", "part index out of range"))?;
            Ok(thickness.to_le_bytes().to_vec())
        }
        "approach_travel" => {
            let mut r = WireReader::new(payload);
            let part_set_handle = r.read_u64()?;
            let part_a = r.read_u32()? as usize;
            let part_b = r.read_u32()? as usize;
            let raw = r.read_bytes(r.remaining())?;

            let mut br = BinReader::new(raw);
            let flags = br.u8().ok_or_else(|| malformed("payload"))?;
            let _pad = br.take(7).ok_or_else(|| malformed("payload"))?;
            let has_relative = (flags & 1) != 0;
            let has_max_travel = (flags & 2) != 0;
            let reach = br.f64().ok_or_else(|| malformed("payload"))?;
            let max_travel_raw = br.f64().ok_or_else(|| malformed("payload"))?;
            let pose_a = br.affine().ok_or_else(|| malformed("payload"))?;
            let pose_b = br.affine().ok_or_else(|| malformed("payload"))?;
            let relative = if has_relative {
                Some(br.affine().ok_or_else(|| malformed("payload"))?)
            } else {
                None
            };
            let motion_a = br.motion_bound().ok_or_else(|| malformed("payload"))?;
            let motion_b = br.motion_bound().ok_or_else(|| malformed("payload"))?;
            let max_travel = if has_max_travel {
                Some(max_travel_raw)
            } else {
                None
            };

            let set = rt
                .part_sets
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let travel = part_approach_travel(
                set,
                part_a,
                &pose_a,
                part_b,
                &pose_b,
                &motion_a,
                &motion_b,
                reach,
                max_travel,
                relative.as_ref(),
            )
            .ok_or_else(|| KernelError::invalid_value("partIdx", "part index out of range"))?;
            Ok(travel.to_le_bytes().to_vec())
        }
        "overlapping_pairs" => {
            let mut wr = WireReader::new(payload);
            let part_set_handle = wr.read_u64()?;
            let raw = wr.read_bytes(wr.remaining())?;
            let mut r = BinReader::new(raw);
            let pose_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let pad_each = r.f64().ok_or_else(|| malformed("payload"))?;
            let pair_pad = r.f64().ok_or_else(|| malformed("payload"))?;
            let mut poses = Vec::with_capacity(pose_count);
            for _ in 0..pose_count {
                poses.push(r.affine().ok_or_else(|| malformed("payload"))?);
            }
            let set = rt
                .part_sets
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let pairs = part_set_overlapping_pairs(set, &poses, pad_each, pair_pad);
            let mut out = Vec::with_capacity(4 + pairs.len() * 8);
            out.extend_from_slice(&(pairs.len() as u32).to_le_bytes());
            for [a, b] in pairs {
                out.extend_from_slice(&(a as u32).to_le_bytes());
                out.extend_from_slice(&(b as u32).to_le_bytes());
            }
            Ok(out)
        }
        "test_pose" => {
            let mut wr = WireReader::new(payload);
            let part_set_handle = wr.read_u64()?;
            let raw = wr.read_bytes(wr.remaining())?;
            let mut r = BinReader::new(raw);
            let pose_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let override_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let json_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let mut poses = Vec::with_capacity(pose_count);
            for _ in 0..pose_count {
                poses.push(r.affine().ok_or_else(|| malformed("payload"))?);
            }
            let mut overrides = Vec::with_capacity(override_count);
            for _ in 0..override_count {
                overrides.push(r.pose_override().ok_or_else(|| malformed("payload"))?);
            }
            let json_bytes = r.take(json_len).ok_or_else(|| malformed("payload"))?;
            let json_str = std::str::from_utf8(json_bytes)
                .map_err(|_| KernelError::invalid_value("options", "invalid UTF-8"))?;
            let (contacts, options) = if json_str.trim().is_empty() {
                (Vec::new(), PoseOptions::default())
            } else {
                let root =
                    parse_json(json_str).map_err(|e| KernelError::invalid_value("options", e))?;
                let contacts = match root.get("contacts") {
                    None | Some(JsonVal::Null) => Vec::new(),
                    Some(v) => parse_designed_contacts(v)
                        .map_err(|e| KernelError::invalid_value("contacts", e))?,
                };
                let options = parse_pose_options(&root)
                    .map_err(|e| KernelError::invalid_value("options", e))?;
                (contacts, options)
            };

            let set = rt
                .part_sets
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let report = part_set_test_pose(set, &poses, &contacts, &options, &overrides);
            Ok(serialize_pose_report(&report).into_bytes())
        }
        "part_groups" => {
            let mut wr = WireReader::new(payload);
            let part_set_handle = wr.read_u64()?;
            let raw = wr.read_bytes(wr.remaining())?;
            let mut r = BinReader::new(raw);
            let pose_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let seed_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let override_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let pair_flags_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let gap = r.f64().ok_or_else(|| malformed("payload"))?;
            let mut poses = Vec::with_capacity(pose_count);
            for _ in 0..pose_count {
                poses.push(r.affine().ok_or_else(|| malformed("payload"))?);
            }
            let mut seeds = Vec::with_capacity(seed_count);
            for _ in 0..seed_count {
                seeds.push(r.u32().ok_or_else(|| malformed("payload"))? as usize);
            }
            let mut overrides = Vec::with_capacity(override_count);
            for _ in 0..override_count {
                overrides.push(r.pose_override().ok_or_else(|| malformed("payload"))?);
            }
            let pair_flags = r.take(pair_flags_len).ok_or_else(|| malformed("payload"))?;

            let set = rt
                .part_sets
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let res = part_set_part_groups(set, &poses, pair_flags, &seeds, gap, &overrides);
            Ok(serialize_part_groups(&res).into_bytes())
        }
        "scan_interval_keep" => {
            let mut wr = WireReader::new(payload);
            let part_set_handle = wr.read_u64()?;
            let raw = wr.read_bytes(wr.remaining())?;
            let mut r = BinReader::new(raw);
            let has_clearance = r.u8().ok_or_else(|| malformed("payload"))? != 0;
            let _pad = r.take(7).ok_or_else(|| malformed("payload"))?;
            let max_travel = r.f64().ok_or_else(|| malformed("payload"))?;
            let clearance_raw = r.f64().ok_or_else(|| malformed("payload"))?;
            let item_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let _pad2 = r.u32().ok_or_else(|| malformed("payload"))?;
            let mut items = Vec::with_capacity(item_count);
            for _ in 0..item_count {
                let pair_index = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                let part_a = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                let part_b = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                let check_dips = r.u32().ok_or_else(|| malformed("payload"))? != 0;
                let d0 = r.f64().ok_or_else(|| malformed("payload"))?;
                let d1 = r.f64().ok_or_else(|| malformed("payload"))?;
                let rel = r.affine().ok_or_else(|| malformed("payload"))?;
                let motion_a = r.motion_bound().ok_or_else(|| malformed("payload"))?;
                let motion_b = r.motion_bound().ok_or_else(|| malformed("payload"))?;
                items.push(ScanIntervalItem {
                    pair_index,
                    part_a,
                    part_b,
                    rel,
                    motion_a,
                    motion_b,
                    check_dips,
                    d0,
                    d1,
                    sample_pair: None,
                });
            }
            let opts = ScanIntervalKeepOptions {
                max_travel,
                clearance: if has_clearance {
                    Some(clearance_raw)
                } else {
                    None
                },
            };
            let set = rt
                .part_sets
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let keep = part_set_scan_interval_keep(set, &items, &opts);
            let mut out = Vec::with_capacity(4 + keep.len() * 4);
            out.extend_from_slice(&(keep.len() as u32).to_le_bytes());
            for idx in keep {
                out.extend_from_slice(&(idx as u32).to_le_bytes());
            }
            Ok(out)
        }
        "scan_path_samples" => {
            let mut wr = WireReader::new(payload);
            let part_set_handle = wr.read_u64()?;
            let raw = wr.read_bytes(wr.remaining())?;
            let mut r = BinReader::new(raw);
            let flags = r.u8().ok_or_else(|| malformed("payload"))?;
            let _pad = r.take(3).ok_or_else(|| malformed("payload"))?;
            let has_clearance = (flags & 1) != 0;
            let has_max_travel = (flags & 2) != 0;
            let suggest = (flags & 4) != 0;
            let has_initial_states = (flags & 8) != 0;
            let pair_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let sample_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let interval_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let tolerance = r.f64().ok_or_else(|| malformed("payload"))?;
            let clearance_raw = r.f64().ok_or_else(|| malformed("payload"))?;
            let max_travel_raw = r.f64().ok_or_else(|| malformed("payload"))?;

            let mut pairs = Vec::with_capacity(pair_count);
            let mut designed_tolerances = Vec::with_capacity(pair_count);
            for _ in 0..pair_count {
                let a = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                let b = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                let has_designed = r.u8().ok_or_else(|| malformed("payload"))? != 0;
                let _ppad = r.take(7).ok_or_else(|| malformed("payload"))?;
                let designed_tol = r.f64().ok_or_else(|| malformed("payload"))?;
                pairs.push([a, b]);
                designed_tolerances.push(if has_designed {
                    Some(designed_tol)
                } else {
                    None
                });
            }

            let initial_states = if has_initial_states {
                let mut states = Vec::with_capacity(pair_count);
                for _ in 0..pair_count {
                    let first_under = r.f64().ok_or_else(|| malformed("payload"))?;
                    let smallest = r.f64().ok_or_else(|| malformed("payload"))?;
                    states.push(ScanPairState {
                        first_under,
                        smallest,
                    });
                }
                Some(states)
            } else {
                None
            };

            let mut samples = Vec::with_capacity(sample_count);
            for _ in 0..sample_count {
                let u = r.f64().ok_or_else(|| malformed("payload"))?;
                let pose_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                let override_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                let active_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                let exact = r.u32().ok_or_else(|| malformed("payload"))? != 0;
                let mut poses = Vec::with_capacity(pose_count);
                for _ in 0..pose_count {
                    poses.push(r.affine().ok_or_else(|| malformed("payload"))?);
                }
                let mut relatives = Vec::with_capacity(override_count);
                for _ in 0..override_count {
                    relatives.push(r.pose_override().ok_or_else(|| malformed("payload"))?);
                }
                let mut active_pairs = Vec::with_capacity(active_count);
                for _ in 0..active_count {
                    active_pairs.push(r.u32().ok_or_else(|| malformed("payload"))? as usize);
                }
                samples.push(ScanSampleInput {
                    u,
                    poses,
                    relatives,
                    active_pairs,
                    exact,
                });
            }

            let mut intervals = Vec::with_capacity(interval_count);
            for _ in 0..interval_count {
                let item_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                let _ipad = r.u32().ok_or_else(|| malformed("payload"))?;
                let mut group = Vec::with_capacity(item_count);
                for _ in 0..item_count {
                    let pair_index = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                    let part_a = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                    let part_b = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                    let item_flags = r.u32().ok_or_else(|| malformed("payload"))?;
                    let s0_idx = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                    let s1_idx = r.u32().ok_or_else(|| malformed("payload"))? as usize;
                    let d0 = r.f64().ok_or_else(|| malformed("payload"))?;
                    let d1 = r.f64().ok_or_else(|| malformed("payload"))?;
                    let rel = r.affine().ok_or_else(|| malformed("payload"))?;
                    let motion_a = r.motion_bound().ok_or_else(|| malformed("payload"))?;
                    let motion_b = r.motion_bound().ok_or_else(|| malformed("payload"))?;
                    group.push(ScanIntervalItem {
                        pair_index,
                        part_a,
                        part_b,
                        rel,
                        motion_a,
                        motion_b,
                        check_dips: (item_flags & 1) != 0,
                        d0,
                        d1,
                        sample_pair: if (item_flags & 2) != 0 {
                            Some([s0_idx, s1_idx])
                        } else {
                            None
                        },
                    });
                }
                intervals.push(group);
            }

            let options = ScanPathSamplesOptions {
                tolerance,
                clearance: if has_clearance {
                    Some(clearance_raw)
                } else {
                    None
                },
                max_travel: if has_max_travel {
                    Some(max_travel_raw)
                } else {
                    None
                },
                suggest,
            };

            let set = rt
                .part_sets
                .get(Handle(part_set_handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let res = part_set_scan_path_samples(
                set,
                &samples,
                &pairs,
                &designed_tolerances,
                initial_states.as_deref(),
                &options,
                &intervals,
            );
            Ok(serialize_scan_path_samples(&res).into_bytes())
        }
        "motion_occupy_poses" => {
            let mut r = BinReader::new(payload);
            let fxsd_len = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let pose_count = r.u32().ok_or_else(|| malformed("payload"))? as usize;
            let closed = r.u32().ok_or_else(|| malformed("payload"))? != 0;
            let _pad = r.u32().ok_or_else(|| malformed("payload"))?;
            let box_min = r.vec3().ok_or_else(|| malformed("payload"))?;
            let box_max = r.vec3().ok_or_else(|| malformed("payload"))?;
            let voxel = r.f64().ok_or_else(|| malformed("payload"))?;
            let reach = r.f64().ok_or_else(|| malformed("payload"))?;

            let mut poses = Vec::with_capacity(pose_count);
            for _ in 0..pose_count {
                poses.push(r.affine().ok_or_else(|| malformed("payload"))?);
            }
            let fxsd_bytes = r.take(fxsd_len).ok_or_else(|| malformed("payload"))?;
            if r.pos != payload.len() {
                return Err(malformed("payload"));
            }

            match occupy_poses_checked(fxsd_bytes, box_min, box_max, voxel, reach, closed, &poses) {
                Ok(keys) => {
                    let mut blob = Vec::with_capacity(8 + keys.len() * 8);
                    blob.extend_from_slice(&(keys.len() as u32).to_le_bytes());
                    blob.extend_from_slice(&0u32.to_le_bytes());
                    for k in keys {
                        blob.extend_from_slice(&(k as f64).to_le_bytes());
                    }
                    Ok(pack_rpc_reply(0, blob))
                }
                Err(MotionOccupyError::CellOutOfRange([i, j, k])) => {
                    let mut blob = Vec::with_capacity(12);
                    blob.extend_from_slice(&i.to_le_bytes());
                    blob.extend_from_slice(&j.to_le_bytes());
                    blob.extend_from_slice(&k.to_le_bytes());
                    Ok(pack_rpc_reply(1, blob))
                }
                Err(MotionOccupyError::Decode(err)) => Err(err),
            }
        }
        "motion_overlap_sorted" => {
            let mut r = WireReader::new(payload);
            let voxel = r.read_f64()?;
            let include_keys = r.read_u8()? != 0;
            let a_len = r.read_u32()? as usize;
            let a_raw = r.read_bytes(
                a_len
                    .checked_mul(8)
                    .ok_or_else(|| KernelError::invalid_value("a", "byte length overflow"))?,
            )?;
            let b_len = r.read_u32()? as usize;
            let b_raw = r.read_bytes(
                b_len
                    .checked_mul(8)
                    .ok_or_else(|| KernelError::invalid_value("b", "byte length overflow"))?,
            )?;
            let a_keys = read_u64_keys_from_f64_bytes(a_raw, a_len, "a")?;
            let b_keys = read_u64_keys_from_f64_bytes(b_raw, b_len, "b")?;
            let res = overlap_sorted(&a_keys, &b_keys, voxel, include_keys);
            let mut blob = Vec::with_capacity(88 + res.shared_keys.len() * 8);
            blob.extend_from_slice(&(res.count as u32).to_le_bytes());
            blob.extend_from_slice(&(u32::from(res.bounds.is_some())).to_le_bytes());
            blob.extend_from_slice(&res.volume.to_le_bytes());
            let (min_b, max_b) = res.bounds.map_or(([0.0; 3], [0.0; 3]), |b| (b[0], b[1]));
            let centroid = res.centroid.unwrap_or([0.0; 3]);
            for v in min_b {
                blob.extend_from_slice(&v.to_le_bytes());
            }
            for v in max_b {
                blob.extend_from_slice(&v.to_le_bytes());
            }
            for v in centroid {
                blob.extend_from_slice(&v.to_le_bytes());
            }
            for k in res.shared_keys {
                blob.extend_from_slice(&(k as f64).to_le_bytes());
            }
            Ok(blob)
        }
        "fxem_directed_hausdorff" => {
            let mut r = WireReader::new(payload);
            let work = r.read_f64()?;
            let fxem_a = r.read_blob()?;
            let fxem_b = r.read_blob()?;
            let (ab, ba, sampled_ab, sampled_ba) = fxem_directed_hausdorff(fxem_a, fxem_b, work)
                .map_err(|msg| KernelError::invalid_value("fxem", msg))?;
            let mut out = Vec::with_capacity(24);
            out.extend_from_slice(&ab.to_le_bytes());
            out.extend_from_slice(&ba.to_le_bytes());
            out.extend_from_slice(&u32::from(sampled_ab).to_le_bytes());
            out.extend_from_slice(&u32::from(sampled_ba).to_le_bytes());
            Ok(out)
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown interference RPC method 'rpc.interf.{submethod}'"),
        )),
    }
}
