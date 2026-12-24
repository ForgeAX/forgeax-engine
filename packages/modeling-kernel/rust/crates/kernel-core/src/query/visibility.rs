//! Visibility audit (`auditVisibility`) and UV seam visibility (`measureSeamVisibility`)
//! operating directly on `EditMesh` with exact parity to `visibility-audit.ts` and
//! `seam-visibility.ts`.

use std::collections::{BTreeSet, HashMap};
use std::fmt::Write as _;

use crate::dmath::{cos, sin};
use crate::mesh::bvh::TriSoupBvh;
use crate::mesh::geom::{
    dot, face_centroid, face_newell, face_normal, length, normalize, sub, Vec3,
};
use crate::mesh::triangulate::triangulate_loop;
use crate::mesh::{CornerChannelKind, EditMesh, FACE_ROLE_MASK, FACE_ROLE_SHIFT, NONE};
use crate::ops::bevel_full::BevelError;
use crate::uv::sparse_full::WorkBudget;
use crate::uv::unwrap_full::{channel_islands, UnionFind};

pub const DEFAULT_VIEWS: usize = 96;
pub const MAX_VIEWS: usize = 4096;
pub const FACING: f64 = 0.15;

const RANGE: f64 = 2.0;
const MAX_FACES: usize = 32;
const MAX_CHAINS: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
enum PartRole {
    Form = 0,
    Detail = 1,
    Tool = 2,
}

impl PartRole {
    const ALL: [Self; 3] = [Self::Form, Self::Detail, Self::Tool];

    const fn as_str(self) -> &'static str {
        match self {
            Self::Form => "form",
            Self::Detail => "detail",
            Self::Tool => "tool",
        }
    }

    fn from_mesh_face(mesh: &EditMesh, f: i32) -> Self {
        match (mesh.f_flags[f as usize] & FACE_ROLE_MASK) >> FACE_ROLE_SHIFT {
            1 => Self::Detail,
            2 => Self::Tool,
            _ => Self::Form,
        }
    }

    fn parse(s: &str) -> Option<Self> {
        match s {
            "form" => Some(Self::Form),
            "detail" => Some(Self::Detail),
            "tool" => Some(Self::Tool),
            _ => None,
        }
    }
}

fn parse_channel_name(s: &str) -> Option<CornerChannelKind> {
    match s {
        "uv0" => Some(CornerChannelKind::Uv0),
        "uv1" => Some(CornerChannelKind::Uv1),
        "uv2" => Some(CornerChannelKind::Uv2),
        "uv3" => Some(CornerChannelKind::Uv3),
        "uv4" => Some(CornerChannelKind::Uv4),
        "uv5" => Some(CornerChannelKind::Uv5),
        "uv6" => Some(CornerChannelKind::Uv6),
        "uv7" => Some(CornerChannelKind::Uv7),
        "color" => Some(CornerChannelKind::Color),
        "domain" => Some(CornerChannelKind::Domain),
        _ => None,
    }
}

// -----------------------------------------------------------------------------
// Minimal zero-dependency JSON parser & serializer
// -----------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(Vec<(String, JsonVal)>),
}

struct JsonParser<'a> {
    s: &'a [u8],
    i: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            s: input.as_bytes(),
            i: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\t' | b'\r' | b'\n') {
            self.i += 1;
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.s.get(self.i).copied()
    }

    fn eat(&mut self, b: u8) -> bool {
        self.skip_ws();
        if self.s.get(self.i) == Some(&b) {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn parse_root_object(&mut self) -> Result<Vec<(String, JsonVal)>, String> {
        self.skip_ws();
        if self.i == self.s.len() {
            return Ok(Vec::new());
        }
        let val = self.parse_value()?;
        self.skip_ws();
        if self.i != self.s.len() {
            return Err(err_json(
                "model-invalid-argument",
                "options is a valid JSON object",
                "{\"code\":\"options\"}",
                None,
            ));
        }
        match val {
            JsonVal::Obj(entries) => Ok(entries),
            JsonVal::Null => Ok(Vec::new()),
            _ => Err(err_json(
                "model-invalid-argument",
                "options is a JSON object",
                "{\"code\":\"options\"}",
                None,
            )),
        }
    }

    fn parse_value(&mut self) -> Result<JsonVal, String> {
        let Some(b) = self.peek() else {
            return Err(err_json(
                "model-invalid-argument",
                "valid JSON value",
                "{\"code\":\"options\"}",
                None,
            ));
        };
        match b {
            b'{' => self.parse_object().map(JsonVal::Obj),
            b'[' => self.parse_array().map(JsonVal::Arr),
            b'"' => self.parse_string().map(JsonVal::Str),
            b't' => self.eat_lit(b"true").map(|()| JsonVal::Bool(true)),
            b'f' => self.eat_lit(b"false").map(|()| JsonVal::Bool(false)),
            b'n' => self.eat_lit(b"null").map(|()| JsonVal::Null),
            b'-' | b'0'..=b'9' => self.parse_number().map(JsonVal::Num),
            _ => Err(err_json(
                "model-invalid-argument",
                "valid JSON value",
                "{\"code\":\"options\"}",
                None,
            )),
        }
    }

    fn eat_lit(&mut self, lit: &[u8]) -> Result<(), String> {
        self.skip_ws();
        if self.s.get(self.i..self.i + lit.len()) == Some(lit) {
            self.i += lit.len();
            Ok(())
        } else {
            Err(err_json(
                "model-invalid-argument",
                "valid JSON literal",
                "{\"code\":\"options\"}",
                None,
            ))
        }
    }

    fn parse_object(&mut self) -> Result<Vec<(String, JsonVal)>, String> {
        if !self.eat(b'{') {
            return Err(err_json(
                "model-invalid-argument",
                "valid JSON object",
                "{\"code\":\"options\"}",
                None,
            ));
        }
        let mut entries = Vec::new();
        if self.eat(b'}') {
            return Ok(entries);
        }
        loop {
            let key = self.parse_string()?;
            if !self.eat(b':') {
                return Err(err_json(
                    "model-invalid-argument",
                    "valid JSON object",
                    "{\"code\":\"options\"}",
                    None,
                ));
            }
            let val = self.parse_value()?;
            entries.push((key, val));
            if self.eat(b',') {
                continue;
            }
            if self.eat(b'}') {
                return Ok(entries);
            }
            return Err(err_json(
                "model-invalid-argument",
                "valid JSON object",
                "{\"code\":\"options\"}",
                None,
            ));
        }
    }

    fn parse_array(&mut self) -> Result<Vec<JsonVal>, String> {
        if !self.eat(b'[') {
            return Err(err_json(
                "model-invalid-argument",
                "valid JSON array",
                "{\"code\":\"options\"}",
                None,
            ));
        }
        let mut items = Vec::new();
        if self.eat(b']') {
            return Ok(items);
        }
        loop {
            items.push(self.parse_value()?);
            if self.eat(b',') {
                continue;
            }
            if self.eat(b']') {
                return Ok(items);
            }
            return Err(err_json(
                "model-invalid-argument",
                "valid JSON array",
                "{\"code\":\"options\"}",
                None,
            ));
        }
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if !self.eat(b'"') {
            return Err(err_json(
                "model-invalid-argument",
                "valid JSON string",
                "{\"code\":\"options\"}",
                None,
            ));
        }
        let mut out = String::new();
        while self.i < self.s.len() {
            let b = self.s[self.i];
            self.i += 1;
            if b == b'"' {
                return Ok(out);
            }
            if b == b'\\' {
                if self.i >= self.s.len() {
                    break;
                }
                let esc = self.s[self.i];
                self.i += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let hex = self
                            .s
                            .get(self.i..self.i + 4)
                            .and_then(|sl| std::str::from_utf8(sl).ok())
                            .and_then(|h| u16::from_str_radix(h, 16).ok())
                            .and_then(|c| char::from_u32(u32::from(c)));
                        let Some(ch) = hex else {
                            break;
                        };
                        self.i += 4;
                        out.push(ch);
                    }
                    _ => break,
                }
            } else {
                let start = self.i - 1;
                let Ok(rest) = std::str::from_utf8(&self.s[start..]) else {
                    break;
                };
                let Some(ch) = rest.chars().next() else {
                    break;
                };
                out.push(ch);
                self.i = start + ch.len_utf8();
            }
        }
        Err(err_json(
            "model-invalid-argument",
            "valid JSON string",
            "{\"code\":\"options\"}",
            None,
        ))
    }

    fn parse_number(&mut self) -> Result<f64, String> {
        self.skip_ws();
        let start = self.i;
        if self.s.get(self.i) == Some(&b'-') {
            self.i += 1;
        }
        while self.i < self.s.len() && self.s[self.i].is_ascii_digit() {
            self.i += 1;
        }
        if self.s.get(self.i) == Some(&b'.') {
            self.i += 1;
            while self.i < self.s.len() && self.s[self.i].is_ascii_digit() {
                self.i += 1;
            }
        }
        if matches!(self.s.get(self.i), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(self.s.get(self.i), Some(b'+' | b'-')) {
                self.i += 1;
            }
            while self.i < self.s.len() && self.s[self.i].is_ascii_digit() {
                self.i += 1;
            }
        }
        let text = std::str::from_utf8(&self.s[start..self.i]).unwrap_or("");
        text.parse::<f64>().map_err(|_| {
            err_json(
                "model-invalid-argument",
                "valid JSON number",
                "{\"code\":\"options\"}",
                None,
            )
        })
    }
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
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
}

fn push_json_f64(out: &mut String, v: f64) {
    if !v.is_finite() {
        out.push_str("null");
    } else if v == 0.0 {
        out.push('0');
    } else {
        let _ = write!(out, "{v}");
    }
}

fn format_json_f64(v: f64) -> String {
    let mut s = String::new();
    push_json_f64(&mut s, v);
    s
}

fn push_json_val(out: &mut String, v: &JsonVal) {
    match v {
        JsonVal::Null => out.push_str("null"),
        JsonVal::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        JsonVal::Num(n) => push_json_f64(out, *n),
        JsonVal::Str(s) => push_json_str(out, s),
        JsonVal::Arr(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                push_json_val(out, item);
            }
            out.push(']');
        }
        JsonVal::Obj(entries) => {
            out.push('{');
            for (i, (k, val)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                push_json_str(out, k);
                out.push(':');
                push_json_val(out, val);
            }
            out.push('}');
        }
    }
}

fn err_json(code: &str, expected: &str, detail_json: &str, hint: Option<&str>) -> String {
    let mut out = String::from("{\"code\":");
    push_json_str(&mut out, code);
    out.push_str(",\"expected\":");
    push_json_str(&mut out, expected);
    out.push_str(",\"detail\":");
    out.push_str(detail_json);
    out.push_str(",\"hint\":");
    match hint {
        Some(h) => push_json_str(&mut out, h),
        None => out.push_str("null"),
    }
    out.push('}');
    out
}

fn bevel_err_to_json(err: &BevelError) -> String {
    err_json(
        err.code,
        &err.message,
        &err.detail_json,
        err.hint.as_deref(),
    )
}

// -----------------------------------------------------------------------------
// Shared VisibilityScene & occlusion face extraction
// -----------------------------------------------------------------------------

struct Exposure {
    facing: usize,
    seen: usize,
}

struct SampleQuery {
    point: Vec3,
    face: i32,
    normal: Vec3,
    other_face: i32,
    other_normal: Option<Vec3>,
}

struct VisibilityScene {
    eyes: Vec<Vec3>,
    bvh: Option<TriSoupBvh>,
    triangle_face: Vec<i32>,
}

impl VisibilityScene {
    /// Build occlusion BVH and Fibonacci sphere viewpoints matching `visibilityScene`
    /// and `occlusionFaces(mesh, mesh.faces(), blocking)`.
    fn new(mesh: &EditMesh, blocking: &[PartRole], views: usize) -> Self {
        let all_faces = mesh.faces();
        let mut positions: Vec<f64> = Vec::new();
        let mut indices: Vec<u32> = Vec::new();
        let mut triangle_face: Vec<i32> = Vec::new();
        let mut lo: Vec3 = [f64::INFINITY; 3];
        let mut hi: Vec3 = [f64::NEG_INFINITY; 3];

        let use_shared = !blocking.is_empty()
            && (mesh.vertex_high_water as usize) <= all_faces.len().saturating_mul(2);
        let mut shared: Vec<u32> = if use_shared {
            vec![0u32; mesh.vertex_high_water as usize]
        } else {
            Vec::new()
        };

        let mut pts: Vec<Vec3> = Vec::new();
        let mut local_idx: Vec<u32> = Vec::new();

        for &f in &all_faces {
            let verts = mesh.face_vertices(f);
            pts.clear();
            for &v in &verts {
                let p = mesh.position(v);
                lo[0] = lo[0].min(p[0]);
                lo[1] = lo[1].min(p[1]);
                lo[2] = lo[2].min(p[2]);
                hi[0] = hi[0].max(p[0]);
                hi[1] = hi[1].max(p[1]);
                hi[2] = hi[2].max(p[2]);
                pts.push(p);
            }
            if !blocking.contains(&PartRole::from_mesh_face(mesh, f)) {
                continue;
            }
            let Some(tri) = triangulate_loop(&pts) else {
                continue;
            };
            let base = (positions.len() / 3) as u32;
            local_idx.clear();
            for (k, &v) in verts.iter().enumerate() {
                if use_shared {
                    let vu = v as usize;
                    if shared[vu] > 0 {
                        local_idx.push(shared[vu] - 1);
                    } else {
                        let idx = (positions.len() / 3) as u32;
                        shared[vu] = idx + 1;
                        local_idx.push(idx);
                        let p = pts[k];
                        positions.extend_from_slice(&p);
                    }
                } else {
                    local_idx.push(base + k as u32);
                    let p = pts[k];
                    positions.extend_from_slice(&p);
                }
            }
            for t in tri {
                indices.push(local_idx[t]);
            }
            for _ in 0..(indices.len() / 3 - triangle_face.len()) {
                triangle_face.push(f);
            }
        }

        let (center, diagonal) = if lo[0].is_finite() && hi[0].is_finite() {
            let c = [
                (lo[0] + hi[0]) * 0.5,
                (lo[1] + hi[1]) * 0.5,
                (lo[2] + hi[2]) * 0.5,
            ];
            let d = length(sub(hi, lo)).max(1e-9);
            (c, d)
        } else {
            ([0.0, 0.0, 0.0], 1e-9)
        };

        let bvh = if indices.is_empty() {
            None
        } else {
            Some(TriSoupBvh::build(&positions, &indices, None))
        };

        let golden = std::f64::consts::PI * (3.0 - 5.0_f64.sqrt());
        let mut eyes = Vec::with_capacity(views);
        for i in 0..views {
            let y = 1.0 - (2.0 * (i as f64 + 0.5)) / (views as f64);
            let r = (1.0 - y * y).max(0.0).sqrt();
            let angle = golden * (i as f64);
            eyes.push([
                center[0] + cos(angle) * r * RANGE * diagonal,
                center[1] + y * RANGE * diagonal,
                center[2] + sin(angle) * r * RANGE * diagonal,
            ]);
        }

        Self {
            eyes,
            bvh,
            triangle_face,
        }
    }

    fn sample(
        &self,
        query: &SampleQuery,
        exposure: &mut Exposure,
        mut seen_views: Option<&mut [u8]>,
    ) {
        let mut visits = 0u64;
        for (v, &eye) in self.eyes.iter().enumerate() {
            let raw = [
                eye[0] - query.point[0],
                eye[1] - query.point[1],
                eye[2] - query.point[2],
            ];
            let distance = length(raw);
            let direction = if distance > 0.0 {
                [raw[0] / distance, raw[1] / distance, raw[2] / distance]
            } else {
                [0.0, 0.0, 0.0]
            };
            let facing_main = dot(direction, query.normal) >= FACING;
            let facing_other = query
                .other_normal
                .is_some_and(|n| dot(direction, n) >= FACING);
            if !facing_main && !facing_other {
                continue;
            }
            exposure.facing += 1;
            if let Some(ref bvh) = self.bvh {
                let occluded = bvh
                    .raycast_bake(query.point, direction, distance, true, &mut visits, |tri| {
                        let source = self.triangle_face[tri];
                        source != query.face && source != query.other_face
                    })
                    .is_some();
                if occluded {
                    continue;
                }
            }
            exposure.seen += 1;
            if let Some(ref mut sv) = seen_views {
                sv[v] = 1;
            }
        }
    }
}

// -----------------------------------------------------------------------------
// Option parsing helpers
// -----------------------------------------------------------------------------

fn parse_views_option(val: &JsonVal) -> Result<usize, String> {
    if let JsonVal::Num(v) = val {
        if v.is_finite() && v.fract() == 0.0 && *v >= 6.0 && *v <= MAX_VIEWS as f64 {
            return Ok(*v as usize);
        }
    }
    let mut detail = String::from("{\"code\":\"views\",\"views\":");
    push_json_val(&mut detail, val);
    detail.push('}');
    Err(err_json(
        "model-invalid-argument",
        &format!("views is an integer in [6, {MAX_VIEWS}]"),
        &detail,
        None,
    ))
}

fn parse_unit_interval_option(name: &str, val: &JsonVal) -> Result<f64, String> {
    if let JsonVal::Num(v) = val {
        if *v >= 0.0 && *v <= 1.0 {
            return Ok(*v);
        }
    }
    let mut detail = format!("{{\"code\":\"{name}\",\"{name}\":");
    push_json_val(&mut detail, val);
    detail.push('}');
    Err(err_json(
        "model-invalid-argument",
        &format!("{name} is in [0, 1]"),
        &detail,
        None,
    ))
}

fn parse_occluders_option(val: &JsonVal) -> Result<Vec<PartRole>, String> {
    let JsonVal::Arr(items) = val else {
        let mut detail = String::from("{\"code\":\"occluders\",\"unknown\":[");
        push_json_val(&mut detail, val);
        detail.push_str("]}");
        return Err(err_json(
            "model-invalid-argument",
            "occluders are 'form', 'detail' or 'tool'",
            &detail,
            None,
        ));
    };
    let mut roles = Vec::with_capacity(items.len());
    let mut unknown = Vec::new();
    for item in items {
        match item {
            JsonVal::Str(s) => match PartRole::parse(s) {
                Some(r) => roles.push(r),
                None => unknown.push(item.clone()),
            },
            _ => unknown.push(item.clone()),
        }
    }
    if !unknown.is_empty() {
        let mut detail = String::from("{\"code\":\"occluders\",\"unknown\":");
        push_json_val(&mut detail, &JsonVal::Arr(unknown));
        detail.push('}');
        return Err(err_json(
            "model-invalid-argument",
            "occluders are 'form', 'detail' or 'tool'",
            &detail,
            None,
        ));
    }
    Ok(roles)
}

// -----------------------------------------------------------------------------
// audit_visibility_json
// -----------------------------------------------------------------------------

struct AuditOptions {
    faces: Option<Vec<i32>>,
    views: usize,
    samples: usize,
    min_visible: f64,
    occluders: Vec<PartRole>,
}

fn parse_audit_options(options_json: &str) -> Result<AuditOptions, String> {
    let entries = JsonParser::new(options_json).parse_root_object()?;
    let mut faces: Option<Vec<i32>> = None;
    let mut views = DEFAULT_VIEWS;
    let mut samples = 1usize;
    let mut min_visible = 0.02f64;
    let mut occluders = vec![PartRole::Form, PartRole::Detail];

    for (k, v) in entries {
        if matches!(v, JsonVal::Null) {
            continue;
        }
        match k.as_str() {
            "faces" => {
                let JsonVal::Arr(items) = v else {
                    return Err(err_json(
                        "model-invalid-argument",
                        "faces is an array of face indices",
                        "{\"code\":\"faces\"}",
                        None,
                    ));
                };
                let mut list = Vec::with_capacity(items.len());
                for item in items {
                    let JsonVal::Num(n) = item else {
                        return Err(err_json(
                            "model-invalid-argument",
                            "faces is an array of integer face indices",
                            "{\"code\":\"faces\"}",
                            None,
                        ));
                    };
                    if !n.is_finite() || n.fract() != 0.0 {
                        return Err(err_json(
                            "model-invalid-argument",
                            "faces is an array of integer face indices",
                            "{\"code\":\"faces\"}",
                            None,
                        ));
                    }
                    list.push(n as i32);
                }
                faces = Some(list);
            }
            "views" => views = parse_views_option(&v)?,
            "samples" => {
                if let JsonVal::Num(n) = v {
                    if n == 1.0 {
                        samples = 1;
                    } else if n == 4.0 {
                        samples = 4;
                    } else {
                        let mut detail = String::from("{\"code\":\"samples\",\"samples\":");
                        push_json_val(&mut detail, &v);
                        detail.push('}');
                        return Err(err_json(
                            "model-invalid-argument",
                            "samples is 1 or 4",
                            &detail,
                            None,
                        ));
                    }
                } else {
                    let mut detail = String::from("{\"code\":\"samples\",\"samples\":");
                    push_json_val(&mut detail, &v);
                    detail.push('}');
                    return Err(err_json(
                        "model-invalid-argument",
                        "samples is 1 or 4",
                        &detail,
                        None,
                    ));
                }
            }
            "minVisible" => min_visible = parse_unit_interval_option("minVisible", &v)?,
            "occluders" => occluders = parse_occluders_option(&v)?,
            _ => {}
        }
    }

    Ok(AuditOptions {
        faces,
        views,
        samples,
        min_visible,
        occluders,
    })
}

fn vertex_components(mesh: &EditMesh, faces: &[i32]) -> Vec<Vec<i32>> {
    if faces.is_empty() {
        return Vec::new();
    }
    let mut uf = UnionFind::new(mesh.vertex_high_water as usize);
    let mut ordered = faces.to_vec();
    let mut ascending = true;
    for i in 1..ordered.len() {
        if ordered[i] < ordered[i - 1] {
            ascending = false;
            break;
        }
    }
    for &f in &ordered {
        let first = mesh.f_half[f as usize];
        if first == NONE {
            continue;
        }
        let v0 = mesh.h_vert[first as usize] as usize;
        let mut h = mesh.h_next[first as usize];
        while h != first && h != NONE {
            let vh = mesh.h_vert[h as usize] as usize;
            uf.union(v0, vh);
            h = mesh.h_next[h as usize];
        }
    }
    if !ascending {
        ordered.sort_unstable();
    }
    let mut root_to_group: HashMap<usize, usize> = HashMap::new();
    let mut groups: Vec<Vec<i32>> = Vec::new();
    for f in ordered {
        let first = mesh.f_half[f as usize];
        if first == NONE {
            continue;
        }
        let root = uf.find(mesh.h_vert[first as usize] as usize);
        let idx = *root_to_group.entry(root).or_insert_with(|| {
            let next = groups.len();
            groups.push(Vec::new());
            next
        });
        groups[idx].push(f);
    }
    groups
}

fn sample_points(mesh: &EditMesh, f: i32, count: usize) -> Vec<Vec3> {
    let c = face_centroid(mesh, f);
    if count == 1 {
        return vec![c];
    }
    let mut points = Vec::with_capacity(4);
    points.push(c);
    let n = mesh.f_len[f as usize] as usize;
    let mut half = mesh.f_half[f as usize];
    for i in 0..n {
        if i == 0 || i == n / 3 || i == (2 * n) / 3 {
            let p = mesh.position(mesh.h_vert[half as usize]);
            points.push([
                (c[0] + p[0]) * 0.5,
                (c[1] + p[1]) * 0.5,
                (c[2] + p[2]) * 0.5,
            ]);
        }
        half = mesh.h_next[half as usize];
    }
    points
}

#[derive(Default)]
struct RoleTotals {
    parts: usize,
    area: f64,
    visible_area: f64,
}

struct PartVisibility {
    part: usize,
    role: PartRole,
    faces: usize,
    area: f64,
    visible: f64,
    views: usize,
    tags: Vec<String>,
}

struct VisibilityFinding {
    code: &'static str,
    part: usize,
    role: PartRole,
    visible: f64,
    faces: Vec<i32>,
    hint: &'static str,
}

fn serialize_audit_json(
    views: usize,
    parts: &[PartVisibility],
    findings: &[VisibilityFinding],
    by_role: &[RoleTotals; 3],
) -> String {
    let mut out = String::with_capacity(256 + parts.len() * 128 + findings.len() * 160);
    let _ = write!(out, "{{\"views\":{views},\"parts\":[");
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(
            out,
            "{{\"part\":{},\"role\":\"{}\",\"faces\":{},\"area\":",
            p.part,
            p.role.as_str(),
            p.faces
        );
        push_json_f64(&mut out, p.area);
        out.push_str(",\"visible\":");
        push_json_f64(&mut out, p.visible);
        let _ = write!(out, ",\"views\":{},\"tags\":[", p.views);
        for (j, tag) in p.tags.iter().enumerate() {
            if j > 0 {
                out.push(',');
            }
            push_json_str(&mut out, tag);
        }
        out.push_str("]}");
    }
    out.push_str("],\"findings\":[");
    for (i, f) in findings.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(
            out,
            "{{\"code\":\"{}\",\"part\":{},\"role\":\"{}\",\"visible\":",
            f.code,
            f.part,
            f.role.as_str()
        );
        push_json_f64(&mut out, f.visible);
        out.push_str(",\"faces\":[");
        for (j, &fid) in f.faces.iter().enumerate() {
            if j > 0 {
                out.push(',');
            }
            let _ = write!(out, "{fid}");
        }
        out.push_str("],\"hint\":");
        push_json_str(&mut out, f.hint);
        out.push('}');
    }
    out.push_str("],\"byRole\":{");
    for (i, role) in PartRole::ALL.iter().copied().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let t = &by_role[role as usize];
        let _ = write!(
            out,
            "\"{}\":{{\"parts\":{},\"area\":",
            role.as_str(),
            t.parts
        );
        push_json_f64(&mut out, t.area);
        out.push_str(",\"visibleArea\":");
        push_json_f64(&mut out, t.visible_area);
        out.push('}');
    }
    out.push_str("}}");
    out
}

/// Measure, from a Fibonacci sphere of viewpoints, how much of each vertex-connected part
/// can be seen, and report parts whose role disagrees with visibility.
///
/// `options_json` accepts `{ faces?, views?, occluders?, samples?, minVisible? }`.
pub fn audit_visibility_json(mesh: &EditMesh, options_json: &str) -> Result<String, String> {
    let opts = parse_audit_options(options_json)?;
    let faces: Vec<i32> = match opts.faces {
        Some(list) => list
            .into_iter()
            .filter(|&f| mesh.is_face_alive(f))
            .collect(),
        None => mesh.faces(),
    };

    let mut by_role: [RoleTotals; 3] = Default::default();
    if faces.is_empty() {
        return Ok(serialize_audit_json(opts.views, &[], &[], &by_role));
    }

    let scene = VisibilityScene::new(mesh, &opts.occluders, opts.views);
    let mut by_part_role: [Vec<i32>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    for f in faces {
        by_part_role[PartRole::from_mesh_face(mesh, f) as usize].push(f);
    }

    let mut components: Vec<Vec<i32>> = Vec::new();
    for role in PartRole::ALL {
        components.extend(vertex_components(mesh, &by_part_role[role as usize]));
    }
    components.sort_by_key(|c| c[0]);

    let mut parts = Vec::with_capacity(components.len());
    let mut findings = Vec::new();
    let mut seen = vec![0u8; opts.views];

    for (part, component) in components.into_iter().enumerate() {
        let role = PartRole::from_mesh_face(mesh, component[0]);
        let mut area = 0.0f64;
        let mut exposed = 0.0f64;
        seen.fill(0);
        let mut tags = BTreeSet::new();

        for &f in &component {
            for (t, name) in mesh.tag_names.iter().enumerate() {
                if mesh.has_tag(f, t as i32) {
                    tags.insert(name.clone());
                }
            }
            let newell = face_newell(mesh, f);
            let a = length(newell) * 0.5;
            let n = normalize(newell);
            let points = sample_points(mesh, f, opts.samples);
            let mut exposure = Exposure { facing: 0, seen: 0 };
            for p in points {
                let q = SampleQuery {
                    point: p,
                    face: f,
                    normal: n,
                    other_face: NONE,
                    other_normal: None,
                };
                scene.sample(&q, &mut exposure, Some(&mut seen));
            }
            area += a;
            if exposure.facing > 0 {
                exposed += (a * exposure.seen as f64) / exposure.facing as f64;
            }
        }

        let visible = if area == 0.0 { 0.0 } else { exposed / area };
        let seen_views: usize = seen.iter().map(|&x| x as usize).sum();
        parts.push(PartVisibility {
            part,
            role,
            faces: component.len(),
            area,
            visible,
            views: seen_views,
            tags: tags.into_iter().collect(),
        });

        let totals = &mut by_role[role as usize];
        totals.parts += 1;
        totals.area += area;
        totals.visible_area += exposed;

        let face_sample = || component[..component.len().min(MAX_FACES)].to_vec();
        if role == PartRole::Form && visible < opts.min_visible {
            findings.push(VisibilityFinding {
                code: "form-hidden",
                part,
                role,
                visible,
                faces: face_sample(),
                hint:
                    "interior form part: the low keeps and unwraps it; mark it detail or delete it",
            });
        }
        if role == PartRole::Detail && visible >= opts.min_visible {
            findings.push(VisibilityFinding {
                code: "detail-seen",
                part,
                role,
                visible,
                faces: face_sample(),
                hint: "the low drops this part: the silhouette changes unless the bake covers it",
            });
        }
        if role == PartRole::Tool && visible >= opts.min_visible {
            findings.push(VisibilityFinding {
                code: "tool-seen",
                part,
                role,
                visible,
                faces: face_sample(),
                hint:
                    "a cutter left in the session shows from outside: delete it or mark it detail",
            });
        }
    }

    Ok(serialize_audit_json(
        opts.views, &parts, &findings, &by_role,
    ))
}

// -----------------------------------------------------------------------------
// seam_visibility_json
// -----------------------------------------------------------------------------

struct SeamOptions {
    channel: CornerChannelKind,
    views: usize,
    min_hidden: f64,
    resolution: f64,
    occluders: Vec<PartRole>,
}

fn parse_seam_options(options_json: &str) -> Result<SeamOptions, String> {
    let entries = JsonParser::new(options_json).parse_root_object()?;
    let mut channel = CornerChannelKind::Uv0;
    let mut views = DEFAULT_VIEWS;
    let mut min_hidden = 0.5f64;
    let mut resolution = 1024.0f64;
    let mut occluders = vec![PartRole::Form, PartRole::Detail];

    for (k, v) in entries {
        if matches!(v, JsonVal::Null) {
            continue;
        }
        match k.as_str() {
            "channel" => {
                let parsed = match &v {
                    JsonVal::Str(s) => parse_channel_name(s),
                    _ => None,
                };
                let Some(ch) = parsed else {
                    let mut detail = String::from("{\"code\":\"channel\",\"channel\":");
                    push_json_val(&mut detail, &v);
                    detail.push('}');
                    return Err(err_json(
                        "model-invalid-argument",
                        "channel is a valid corner channel name",
                        &detail,
                        None,
                    ));
                };
                channel = ch;
            }
            "views" => views = parse_views_option(&v)?,
            "minHidden" => min_hidden = parse_unit_interval_option("minHidden", &v)?,
            "resolution" => {
                if let JsonVal::Num(r) = v {
                    if r > 0.0 && r.is_finite() {
                        resolution = r;
                    } else {
                        let mut detail = String::from("{\"code\":\"resolution\",\"resolution\":");
                        push_json_val(&mut detail, &v);
                        detail.push('}');
                        return Err(err_json(
                            "model-invalid-argument",
                            "resolution is a positive number",
                            &detail,
                            None,
                        ));
                    }
                } else {
                    let mut detail = String::from("{\"code\":\"resolution\",\"resolution\":");
                    push_json_val(&mut detail, &v);
                    detail.push('}');
                    return Err(err_json(
                        "model-invalid-argument",
                        "resolution is a positive number",
                        &detail,
                        None,
                    ));
                }
            }
            "occluders" => occluders = parse_occluders_option(&v)?,
            _ => {}
        }
    }

    Ok(SeamOptions {
        channel,
        views,
        min_hidden,
        resolution,
        occluders,
    })
}

struct SeamSample {
    edge: i32,
    mid: Vec3,
    length: f64,
    hidden: f64,
    pair: [usize; 2],
}

struct SeamChain {
    edges: Vec<i32>,
    length: f64,
    hidden: f64,
    islands: [usize; 2],
    worst: Vec3,
}

struct SeamIslandScore {
    island: usize,
    faces: usize,
    border: f64,
    hidden: f64,
    thin: bool,
}

struct SeamReportData {
    views: usize,
    seams: usize,
    length: f64,
    hidden_score: f64,
    visible_length: f64,
    chains: Vec<SeamChain>,
    exposed: usize,
    by_island: Vec<SeamIslandScore>,
}

fn serialize_seam_json(report: &SeamReportData) -> String {
    let mut out =
        String::with_capacity(256 + report.chains.len() * 128 + report.by_island.len() * 96);
    let _ = write!(
        out,
        "{{\"views\":{},\"seams\":{},\"length\":",
        report.views, report.seams
    );
    push_json_f64(&mut out, report.length);
    out.push_str(",\"hiddenScore\":");
    push_json_f64(&mut out, report.hidden_score);
    out.push_str(",\"visibleLength\":");
    push_json_f64(&mut out, report.visible_length);
    out.push_str(",\"chains\":[");
    for (i, c) in report.chains.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"edges\":[");
        for (j, &e) in c.edges.iter().enumerate() {
            if j > 0 {
                out.push(',');
            }
            let _ = write!(out, "{e}");
        }
        out.push_str("],\"length\":");
        push_json_f64(&mut out, c.length);
        out.push_str(",\"hidden\":");
        push_json_f64(&mut out, c.hidden);
        let _ = write!(
            out,
            ",\"islands\":[{},{}],\"worst\":[",
            c.islands[0], c.islands[1]
        );
        push_json_f64(&mut out, c.worst[0]);
        out.push(',');
        push_json_f64(&mut out, c.worst[1]);
        out.push(',');
        push_json_f64(&mut out, c.worst[2]);
        out.push_str("]}");
    }
    let _ = write!(out, "],\"exposed\":{},\"byIsland\":[", report.exposed);
    for (i, isl) in report.by_island.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(
            out,
            "{{\"island\":{},\"faces\":{},\"border\":",
            isl.island, isl.faces
        );
        push_json_f64(&mut out, isl.border);
        out.push_str(",\"hidden\":");
        push_json_f64(&mut out, isl.hidden);
        let _ = write!(
            out,
            ",\"thin\":{}}}",
            if isl.thin { "true" } else { "false" }
        );
    }
    out.push_str("]}");
    out
}

/// Measure UV seam visibility on `mesh`, matching `measureSeamVisibility` in `seam-visibility.ts`.
///
/// `options_json` accepts `{ channel?, views?, occluders?, minHidden?, resolution? }`.
pub fn seam_visibility_json(mesh: &EditMesh, options_json: &str) -> Result<String, String> {
    let opts = parse_seam_options(options_json)?;

    for v in mesh.vertices() {
        let p = mesh.position(v);
        if !(p[0].is_finite() && p[1].is_finite() && p[2].is_finite()) {
            let detail = format!(
                "{{\"code\":\"non-finite-position\",\"vertex\":{v},\"position\":[{},{},{}],\"hint\":\"repair or delete the vertex before measuring seam visibility\"}}",
                format_json_f64(p[0]),
                format_json_f64(p[1]),
                format_json_f64(p[2]),
            );
            return Err(err_json(
                "model-precondition",
                "every vertex position is finite",
                &detail,
                None,
            ));
        }
    }

    let mut work = WorkBudget::unlimited();
    let found =
        channel_islands(mesh, opts.channel, &mut work).map_err(|e| bevel_err_to_json(&e))?;
    let islands = found.islands;
    let face_island = found.face_island;

    let mut seam_edges: Vec<i32> = Vec::new();
    for island in &islands {
        for &h in &island.boundary {
            if (h & 1) == 0 && mesh.h_face[(h ^ 1) as usize] != NONE {
                seam_edges.push(h >> 1);
            }
        }
    }
    seam_edges.sort_unstable();

    let scene = if seam_edges.is_empty() {
        None
    } else {
        Some(VisibilityScene::new(mesh, &opts.occluders, opts.views))
    };

    let mut connected = UnionFind::new(seam_edges.len());
    let mut at_vertex: HashMap<(usize, usize, i32), usize> = HashMap::new();
    let mut total = 0.0f64;
    let mut hidden_length = 0.0f64;
    let mut per_island: Vec<(f64, f64)> = vec![(0.0, 0.0); islands.len()];
    let mut samples: Vec<SeamSample> = Vec::with_capacity(seam_edges.len());

    for (ordinal, &edge) in seam_edges.iter().enumerate() {
        let [a, b] = mesh.edge_vertices(edge);
        let pa = mesh.position(a);
        let pb = mesh.position(b);
        let mid = [
            (pa[0] + pb[0]) * 0.5,
            (pa[1] + pb[1]) * 0.5,
            (pa[2] + pb[2]) * 0.5,
        ];
        let f0 = mesh.h_face[(edge * 2) as usize];
        let f1 = mesh.h_face[(edge * 2 + 1) as usize];
        let mut exposure = Exposure { facing: 0, seen: 0 };
        if let Some(ref sc) = scene {
            let q = SampleQuery {
                point: mid,
                face: f0,
                normal: face_normal(mesh, f0),
                other_face: f1,
                other_normal: Some(face_normal(mesh, f1)),
            };
            sc.sample(&q, &mut exposure, None);
        }
        let hidden = if exposure.facing == 0 {
            1.0
        } else {
            1.0 - (exposure.seen as f64) / (exposure.facing as f64)
        };
        let edge_length = length(sub(pa, pb));
        let x = face_island[f0 as usize] as usize;
        let y = face_island[f1 as usize] as usize;
        let pair = if x <= y { [x, y] } else { [y, x] };

        total += edge_length;
        hidden_length += edge_length * hidden;
        for island_idx in pair {
            per_island[island_idx].0 += edge_length;
            per_island[island_idx].1 += edge_length * hidden;
        }
        for v in [a, b] {
            let key = (pair[0], pair[1], v);
            if let Some(&other) = at_vertex.get(&key) {
                connected.union(ordinal, other);
            } else {
                at_vertex.insert(key, ordinal);
            }
        }
        samples.push(SeamSample {
            edge,
            mid,
            length: edge_length,
            hidden,
            pair,
        });
    }

    let mut group_index: HashMap<usize, usize> = HashMap::new();
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for i in 0..samples.len() {
        let root = connected.find(i);
        let idx = *group_index.entry(root).or_insert_with(|| {
            let next = groups.len();
            groups.push(Vec::new());
            next
        });
        groups[idx].push(i);
    }

    let mut chains: Vec<SeamChain> = groups
        .into_iter()
        .map(|group| {
            let mut len = 0.0f64;
            let mut hid = 0.0f64;
            let mut worst_idx = group[0];
            let mut edges = Vec::with_capacity(group.len());
            for idx in group {
                let s = &samples[idx];
                edges.push(s.edge);
                len += s.length;
                hid += s.length * s.hidden;
                if s.hidden < samples[worst_idx].hidden {
                    worst_idx = idx;
                }
            }
            let worst = &samples[worst_idx];
            SeamChain {
                edges,
                length: len,
                hidden: if len == 0.0 { 1.0 } else { hid / len },
                islands: worst.pair,
                worst: worst.mid,
            }
        })
        .collect();

    chains.sort_by(|a, b| {
        let va = a.length * (1.0 - a.hidden);
        let vb = b.length * (1.0 - b.hidden);
        vb.total_cmp(&va).then_with(|| a.edges[0].cmp(&b.edges[0]))
    });

    let exposed = chains.iter().filter(|c| c.hidden < opts.min_hidden).count();
    chains.truncate(MAX_CHAINS);

    let channel_data = mesh.channels[opts.channel as usize].as_ref();
    let by_island: Vec<SeamIslandScore> = islands
        .iter()
        .enumerate()
        .map(|(i, island)| {
            let mut u0 = f64::INFINITY;
            let mut v0 = f64::INFINITY;
            let mut u1 = f64::NEG_INFINITY;
            let mut v1 = f64::NEG_INFINITY;
            if let Some(data) = channel_data {
                for &h in island.element.keys() {
                    let at = (h as usize) * data.dim;
                    let u = data.values[at] as f64;
                    let v = data.values[at + 1] as f64;
                    u0 = u0.min(u);
                    v0 = v0.min(v);
                    u1 = u1.max(u);
                    v1 = v1.max(v);
                }
            }
            let w = (u1 - u0) * opts.resolution;
            let h = (v1 - v0) * opts.resolution;
            let (border, hid) = per_island[i];
            let min_wh = w.min(h);
            let max_wh = w.max(h);
            SeamIslandScore {
                island: i,
                faces: island.faces.len(),
                border,
                hidden: if border == 0.0 { 1.0 } else { hid / border },
                thin: min_wh < 6.0 || max_wh / min_wh.max(1e-9) >= 6.0,
            }
        })
        .collect();

    let hidden_score = if total == 0.0 {
        1.0
    } else {
        hidden_length / total
    };
    let report = SeamReportData {
        views: opts.views,
        seams: seam_edges.len(),
        length: total,
        hidden_score,
        visible_length: total - hidden_length,
        chains,
        exposed,
        by_island,
    };

    Ok(serialize_seam_json(&report))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::{append_box, tag_faces, Attribution};

    fn set_faces_role(mesh: &mut EditMesh, faces: &[i32], role: PartRole) {
        for &f in faces {
            let cleared = mesh.f_flags[f as usize] & !FACE_ROLE_MASK;
            mesh.f_flags[f as usize] = cleared | ((role as u8) << FACE_ROLE_SHIFT);
        }
    }

    fn assign_per_face_box_uvs(mesh: &mut EditMesh) {
        let faces = mesh.faces();
        for (i, &f) in faces.iter().enumerate() {
            let ox = (i % 4) as f32 * 0.25;
            let oy = (i / 4) as f32 * 0.25;
            let coords = [
                [ox + 0.01, oy + 0.01],
                [ox + 0.20, oy + 0.01],
                [ox + 0.20, oy + 0.20],
                [ox + 0.01, oy + 0.20],
            ];
            for (k, h) in mesh.face_halves(f).into_iter().enumerate() {
                mesh.set_corner(CornerChannelKind::Uv0, h, &coords[k % 4]);
            }
        }
    }

    #[test]
    fn audit_lone_box_fully_exposed() {
        let mut mesh = EditMesh::new();
        let faces = append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        tag_faces(&mut mesh, &faces, "a").unwrap();

        let json = audit_visibility_json(&mesh, "{\"views\":96}").unwrap();
        assert!(json.contains("\"views\":96"));
        assert!(json.contains("\"visible\":1"));
        assert!(json.contains("\"tags\":[\"a\"]"));
        assert!(json.contains("\"findings\":[]"));
    }

    #[test]
    fn audit_detects_form_hidden_detail_seen_and_tool_seen() {
        let mut mesh = EditMesh::new();
        let shell = append_box(
            &mut mesh,
            [4.0, 4.0, 4.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        tag_faces(&mut mesh, &shell, "shell").unwrap();

        let bolt = append_box(
            &mut mesh,
            [0.4, 0.4, 0.4],
            [1, 1, 1],
            [0.0, 0.0, 2.2],
            Attribution::default(),
        )
        .unwrap();
        tag_faces(&mut mesh, &bolt, "bolt").unwrap();
        set_faces_role(&mut mesh, &bolt, PartRole::Detail);

        let core = append_box(
            &mut mesh,
            [0.4, 0.4, 0.4],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        tag_faces(&mut mesh, &core, "core").unwrap();

        let cutter = append_box(
            &mut mesh,
            [0.4, 0.4, 0.4],
            [1, 1, 1],
            [0.0, 2.2, 0.0],
            Attribution::default(),
        )
        .unwrap();
        tag_faces(&mut mesh, &cutter, "cutter").unwrap();
        set_faces_role(&mut mesh, &cutter, PartRole::Tool);

        let json = audit_visibility_json(&mesh, "{}").unwrap();
        assert!(json.contains("\"code\":\"form-hidden\""));
        assert!(json.contains("\"code\":\"detail-seen\""));
        assert!(json.contains("\"code\":\"tool-seen\""));
    }

    #[test]
    fn audit_occluders_and_four_samples() {
        let mut mesh = EditMesh::new();
        let _form = append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let cutter = append_box(
            &mut mesh,
            [3.0, 3.0, 0.2],
            [1, 1, 1],
            [0.0, 0.0, 0.9],
            Attribution::default(),
        )
        .unwrap();
        set_faces_role(&mut mesh, &cutter, PartRole::Tool);

        let plain = audit_visibility_json(&mesh, "{\"views\":64}").unwrap();
        let blocked = audit_visibility_json(
            &mesh,
            "{\"views\":64,\"occluders\":[\"form\",\"detail\",\"tool\"],\"samples\":4}",
        )
        .unwrap();
        assert_ne!(plain, blocked);
        assert!(plain.contains("\"visible\":1"));
    }

    #[test]
    fn audit_validates_options_and_handles_empty_faces() {
        let mut mesh = EditMesh::new();
        append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();

        let empty = audit_visibility_json(&mesh, "{\"faces\":[]}").unwrap();
        assert!(empty.contains("\"parts\":[]"));
        assert!(empty.contains("\"findings\":[]"));

        for bad in [
            "{\"views\":3}",
            "{\"views\":1.5}",
            "{\"samples\":2}",
            "{\"minVisible\":2}",
            "{\"occluders\":[\"bogus\"]}",
        ] {
            let err = audit_visibility_json(&mesh, bad).unwrap_err();
            assert!(err.contains("\"code\":\"model-invalid-argument\""), "{err}");
        }
    }

    #[test]
    fn seam_visibility_detects_seams_slab_occlusion_and_preconditions() {
        let mut bare = EditMesh::new();
        append_box(
            &mut bare,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let err = seam_visibility_json(&bare, "{}").unwrap_err();
        assert!(err.contains("\"code\":\"model-precondition\""), "{err}");

        assign_per_face_box_uvs(&mut bare);
        let open_json = seam_visibility_json(&bare, "{}").unwrap();
        assert!(open_json.contains("\"seams\":12"), "{open_json}");
        assert!(open_json.contains("\"views\":96"), "{open_json}");

        // Box resting on a wide slab: slab occludes bottom seams when occluders include form.
        let mut with_slab = EditMesh::new();
        append_box(
            &mut with_slab,
            [2.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.5, 0.0],
            Attribution::default(),
        )
        .unwrap();
        append_box(
            &mut with_slab,
            [12.0, 1.0, 12.0],
            [1, 1, 1],
            [0.0, -0.5, 0.0],
            Attribution::default(),
        )
        .unwrap();
        assign_per_face_box_uvs(&mut with_slab);
        let slab_json = seam_visibility_json(&with_slab, "{}").unwrap();
        let no_occ_json = seam_visibility_json(&with_slab, "{\"occluders\":[]}").unwrap();
        assert!(slab_json.contains("\"seams\":24"), "{slab_json}");
        assert!(no_occ_json.contains("\"hiddenScore\":0,"), "{no_occ_json}");
        assert!(!slab_json.contains("\"hiddenScore\":0,"), "{slab_json}");

        // Non-finite position precondition check
        let mut bad_pos = bare.clone();
        bad_pos.set_position(0, f64::NAN, 0.0, 0.0);
        let pos_err = seam_visibility_json(&bad_pos, "{}").unwrap_err();
        assert!(
            pos_err.contains("\"code\":\"model-precondition\""),
            "{pos_err}"
        );
        assert!(pos_err.contains("\"non-finite-position\""), "{pos_err}");

        // Invalid option checks
        for bad in [
            "{\"views\":3}",
            "{\"views\":5000}",
            "{\"minHidden\":2}",
            "{\"resolution\":0}",
            "{\"occluders\":[\"x\"]}",
        ] {
            let e = seam_visibility_json(&bare, bad).unwrap_err();
            assert!(e.contains("\"code\":\"model-invalid-argument\""), "{e}");
        }
    }

    #[test]
    fn seam_visibility_no_seams_and_thin_island_flag() {
        let mut mesh = EditMesh::new();
        let v0 = mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = mesh.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = mesh.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v3 = mesh.add_vertex(0.0, 1.0, 0.0).unwrap();
        let v4 = mesh.add_vertex(2.0, 0.0, 0.0).unwrap();
        let v5 = mesh.add_vertex(2.0, 1.0, 0.0).unwrap();
        let f0 = mesh.add_face(&[v0, v1, v2, v3], 0).unwrap();
        let f1 = mesh.add_face(&[v1, v4, v5, v2], 0).unwrap();
        for f in [f0, f1] {
            for h in mesh.face_halves(f) {
                let p = mesh.position(mesh.h_vert[h as usize]);
                mesh.set_corner(
                    CornerChannelKind::Uv0,
                    h,
                    &[(p[0] * 0.5) as f32, p[1] as f32],
                );
            }
        }
        let json = seam_visibility_json(&mesh, "{\"resolution\":1024}").unwrap();
        assert!(json.contains("\"seams\":0"), "{json}");
        assert!(json.contains("\"hiddenScore\":1"), "{json}");
        assert!(json.contains("\"chains\":[]"), "{json}");
        assert!(json.contains("\"thin\":false"), "{json}");

        let tiny = seam_visibility_json(&mesh, "{\"resolution\":4}").unwrap();
        assert!(tiny.contains("\"thin\":true"), "{tiny}");
    }
}
