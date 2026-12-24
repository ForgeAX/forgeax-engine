//! Strict FXEM v1 binary snapshot encoder/decoder and corner-UV binary encoder matching `fxem.ts`.

use std::collections::BTreeMap;

use crate::mesh::{CornerChannelKind, EditMesh, CHANNEL_COUNT, NONE};
use crate::ops::bevel_full::BevelError;
use crate::query::export_mesh::compact_edit_mesh_with_names;

pub const FXEM_VERSION: u16 = 1;
const MAGIC: u32 = 0x4d45_5846; // "FXEM" little-endian
const HEADER_BYTES: usize = 64;
const ENTRY_BYTES: usize = 24;

/// Name tables and tag-word count carried by an FXEM v1 snapshot's strings section.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FxemNames {
    pub tags: Vec<String>,
    pub labels: Vec<String>,
    pub roles: Vec<String>,
    pub materials: Vec<String>,
    pub tag_words: usize,
    pub patch_count: u32,
}

impl FxemNames {
    /// Extract canonical FXEM name tables directly from an `EditMesh`.
    pub fn from_mesh(mesh: &EditMesh) -> Self {
        let tag_words = 1usize.max(mesh.tag_names.len().div_ceil(32));
        Self {
            tags: mesh.tag_names.clone(),
            labels: if mesh.label_names.is_empty() {
                vec![String::new()]
            } else {
                mesh.label_names.clone()
            },
            roles: if mesh.role_names.is_empty() {
                vec![String::new()]
            } else {
                mesh.role_names.clone()
            },
            materials: if mesh.material_names.is_empty() {
                vec!["Default".to_string()]
            } else {
                mesh.material_names.clone()
            },
            tag_words,
            patch_count: mesh.domain_patch_count(),
        }
    }
}

const SEC_POSITION: u32 = 1;
const SEC_HALF_VERTEX: u32 = 2;
const SEC_HALF_NEXT: u32 = 3;
const SEC_HALF_FACE: u32 = 4;
const SEC_EDGE_FLAGS: u32 = 5;
const SEC_FACE_HALF: u32 = 6;
const SEC_FACE_LENGTH: u32 = 7;
const SEC_FACE_MATERIAL: u32 = 8;
const SEC_FACE_LABEL: u32 = 9;
const SEC_FACE_ROLE: u32 = 10;
const SEC_FACE_FLAGS: u32 = 11;
const SEC_FACE_TAGS: u32 = 12;
const SEC_STRINGS: u32 = 13;
const SEC_CHANNEL_VALUES: u32 = 100;
const SEC_CHANNEL_SET: u32 = 200;

fn invalid(reason: &str, detail_json: String) -> BevelError {
    BevelError {
        code: "model-precondition",
        message: format!("a valid FXEM v{FXEM_VERSION} snapshot ({reason})"),
        detail_json,
        hint: None,
    }
}

fn read_u16_le(bytes: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([bytes[off], bytes[off + 1]])
}

fn read_u32_le(bytes: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

fn read_i32_le(bytes: &[u8], off: usize) -> i32 {
    i32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

fn read_f32_le(bytes: &[u8], off: usize) -> f32 {
    f32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

fn read_f64_le(bytes: &[u8], off: usize) -> f64 {
    f64::from_le_bytes([
        bytes[off],
        bytes[off + 1],
        bytes[off + 2],
        bytes[off + 3],
        bytes[off + 4],
        bytes[off + 5],
        bytes[off + 6],
        bytes[off + 7],
    ])
}

fn section_elem_size(kind: u32) -> Option<u32> {
    match kind {
        SEC_POSITION => Some(8),
        SEC_HALF_VERTEX | SEC_HALF_NEXT | SEC_HALF_FACE | SEC_FACE_HALF | SEC_FACE_LENGTH
        | SEC_FACE_MATERIAL | SEC_FACE_LABEL | SEC_FACE_ROLE | SEC_FACE_TAGS => Some(4),
        SEC_EDGE_FLAGS | SEC_FACE_FLAGS | SEC_STRINGS => Some(1),
        k if (SEC_CHANNEL_VALUES..SEC_CHANNEL_VALUES + CHANNEL_COUNT as u32).contains(&k) => {
            Some(4)
        }
        k if (SEC_CHANNEL_SET..SEC_CHANNEL_SET + CHANNEL_COUNT as u32).contains(&k) => Some(1),
        _ => None,
    }
}

struct StringsSection {
    tags: Vec<String>,
    labels: Vec<String>,
    roles: Vec<String>,
    materials: Vec<String>,
    tag_words: usize,
    patch_count: u32,
}

struct JsonCursor<'a> {
    s: &'a [u8],
    i: usize,
}

impl<'a> JsonCursor<'a> {
    fn skip_ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\t' | b'\r' | b'\n') {
            self.i += 1;
        }
    }

    fn eat(&mut self, b: u8) -> bool {
        self.skip_ws();
        if self.i < self.s.len() && self.s[self.i] == b {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn parse_string(&mut self) -> Option<String> {
        self.skip_ws();
        if self.i >= self.s.len() || self.s[self.i] != b'"' {
            return None;
        }
        self.i += 1;
        let mut out = String::new();
        while self.i < self.s.len() {
            let b = self.s[self.i];
            self.i += 1;
            if b == b'"' {
                return Some(out);
            }
            if b == b'\\' {
                if self.i >= self.s.len() {
                    return None;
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
                        if self.i + 4 > self.s.len() {
                            return None;
                        }
                        let hex = std::str::from_utf8(&self.s[self.i..self.i + 4]).ok()?;
                        let code = u16::from_str_radix(hex, 16).ok()?;
                        self.i += 4;
                        out.push(char::from_u32(u32::from(code))?);
                    }
                    _ => return None,
                }
            } else {
                // Multi-byte UTF-8 slice
                let start = self.i - 1;
                let rest = std::str::from_utf8(&self.s[start..]).ok()?;
                let ch = rest.chars().next()?;
                out.push(ch);
                self.i = start + ch.len_utf8();
            }
        }
        None
    }

    fn parse_string_array(&mut self) -> Option<Vec<String>> {
        if !self.eat(b'[') {
            return None;
        }
        let mut items = Vec::new();
        if self.eat(b']') {
            return Some(items);
        }
        loop {
            items.push(self.parse_string()?);
            if self.eat(b',') {
                continue;
            }
            if self.eat(b']') {
                return Some(items);
            }
            return None;
        }
    }

    fn parse_usize(&mut self) -> Option<usize> {
        self.skip_ws();
        let start = self.i;
        while self.i < self.s.len() && self.s[self.i].is_ascii_digit() {
            self.i += 1;
        }
        if self.i == start {
            return None;
        }
        std::str::from_utf8(&self.s[start..self.i])
            .ok()?
            .parse()
            .ok()
    }
}

fn parse_strings(raw: &[u8]) -> Option<StringsSection> {
    let _ = std::str::from_utf8(raw).ok()?;
    let mut cur = JsonCursor { s: raw, i: 0 };
    if !cur.eat(b'{') {
        return None;
    }
    let mut tags = None;
    let mut labels = None;
    let mut roles = None;
    let mut materials = None;
    let mut tag_words = None;
    let mut patch_count = 0u32;
    if !cur.eat(b'}') {
        loop {
            let key = cur.parse_string()?;
            if !cur.eat(b':') {
                return None;
            }
            match key.as_str() {
                "tags" => tags = Some(cur.parse_string_array()?),
                "labels" => labels = Some(cur.parse_string_array()?),
                "roles" => roles = Some(cur.parse_string_array()?),
                "materials" => materials = Some(cur.parse_string_array()?),
                "tagWords" => tag_words = Some(cur.parse_usize()?),
                "patchCount" => patch_count = cur.parse_usize()? as u32,
                _ => return None,
            }
            if cur.eat(b',') {
                continue;
            }
            if cur.eat(b'}') {
                break;
            }
            return None;
        }
    }
    let tags = tags?;
    let labels = labels?;
    let roles = roles?;
    let materials = materials?;
    let tag_words = tag_words?;
    if labels.is_empty() || roles.is_empty() || materials.is_empty() {
        return None;
    }
    Some(StringsSection {
        tags,
        labels,
        roles,
        materials,
        tag_words,
        patch_count,
    })
}

/// Decode a canonical FXEM v1 snapshot into an `EditMesh` with full validation.
pub fn decode_fxem(bytes: &[u8]) -> Result<EditMesh, BevelError> {
    decode_fxem_inner(bytes, true)
}

/// Decode a canonical FXEM v1 snapshot into an `EditMesh` and its explicit `FxemNames` tables.
pub fn decode_fxem_with_names(bytes: &[u8]) -> Result<(EditMesh, FxemNames), BevelError> {
    let mesh = decode_fxem_inner(bytes, true)?;
    let names = FxemNames {
        tags: mesh.tag_names.clone(),
        labels: mesh.label_names.clone(),
        roles: mesh.role_names.clone(),
        materials: mesh.material_names.clone(),
        tag_words: mesh.tag_words,
        patch_count: mesh.patch_count,
    };
    Ok((mesh, names))
}

/// Decode a canonical FXEM v1 snapshot while permitting non-finite corner channel values
/// (used by diagnostic/measurement queries like `measureUv`).
pub fn decode_fxem_lenient(bytes: &[u8]) -> Result<EditMesh, BevelError> {
    decode_fxem_inner(bytes, false)
}

fn decode_fxem_inner(bytes: &[u8], require_finite_corners: bool) -> Result<EditMesh, BevelError> {
    if bytes.len() < HEADER_BYTES {
        return Err(invalid("truncated header", "{}".to_string()));
    }
    if read_u32_le(bytes, 0) != MAGIC {
        return Err(invalid("magic", "{}".to_string()));
    }
    let version = read_u16_le(bytes, 4);
    if version != FXEM_VERSION {
        return Err(invalid("version", format!("{{\"version\":{version}}}")));
    }
    let v = read_u32_le(bytes, 8) as usize;
    let h = read_u32_le(bytes, 12) as usize;
    let f = read_u32_le(bytes, 16) as usize;
    let count = read_u32_le(bytes, 20) as usize;
    if HEADER_BYTES + count.saturating_mul(ENTRY_BYTES) > bytes.len() {
        return Err(invalid("truncated section table", "{}".to_string()));
    }

    let mut sections: BTreeMap<u32, &[u8]> = BTreeMap::new();
    for i in 0..count {
        let entry = HEADER_BYTES + i * ENTRY_BYTES;
        let kind = read_u32_le(bytes, entry);
        let elem = read_u32_le(bytes, entry + 4);
        let elem_count = read_u32_le(bytes, entry + 8) as usize;
        let start = read_u32_le(bytes, entry + 12) as usize;
        let length = read_u32_le(bytes, entry + 16) as usize;
        if start.saturating_add(length) > bytes.len() {
            return Err(invalid(
                "section out of range",
                format!("{{\"kind\":{kind}}}"),
            ));
        }
        if sections.contains_key(&kind) {
            return Err(invalid("duplicate section", format!("{{\"kind\":{kind}}}")));
        }
        let Some(expected_elem) = section_elem_size(kind) else {
            continue;
        };
        if elem != expected_elem
            || length % (expected_elem as usize) != 0
            || elem_count.saturating_mul(expected_elem as usize) != length
        {
            return Err(invalid("section shape", format!("{{\"kind\":{kind}}}")));
        }
        sections.insert(kind, &bytes[start..start + length]);
    }

    let strings_raw = sections.get(&SEC_STRINGS).copied().unwrap_or(&[]);
    let Some(strings) = parse_strings(strings_raw) else {
        return Err(invalid("strings section", "{}".to_string()));
    };
    let tag_words = 1usize.max(strings.tags.len().div_ceil(32));
    if strings.tag_words != tag_words {
        return Err(invalid(
            "tag words",
            format!("{{\"tagWords\":{}}}", strings.tag_words),
        ));
    }
    if v.saturating_mul(24) > bytes.len()
        || h.saturating_mul(4) > bytes.len()
        || f.saturating_mul(4) > bytes.len()
    {
        return Err(invalid("element counts", "{}".to_string()));
    }
    if h % 2 != 0 {
        return Err(invalid("half-edge count", "{}".to_string()));
    }

    let read_f64s = |kind: u32, len: usize| -> Option<Vec<f64>> {
        let raw = *sections.get(&kind)?;
        if raw.len() != len * 8 {
            return None;
        }
        let mut out = Vec::with_capacity(len);
        for i in 0..len {
            out.push(read_f64_le(raw, i * 8));
        }
        Some(out)
    };
    let read_i32s = |kind: u32, len: usize| -> Option<Vec<i32>> {
        let raw = *sections.get(&kind)?;
        if raw.len() != len * 4 {
            return None;
        }
        let mut out = Vec::with_capacity(len);
        for i in 0..len {
            out.push(read_i32_le(raw, i * 4));
        }
        Some(out)
    };
    let read_u32s = |kind: u32, len: usize| -> Option<Vec<u32>> {
        let raw = *sections.get(&kind)?;
        if raw.len() != len * 4 {
            return None;
        }
        let mut out = Vec::with_capacity(len);
        for i in 0..len {
            out.push(read_u32_le(raw, i * 4));
        }
        Some(out)
    };
    let read_u8s = |kind: u32, len: usize| -> Option<&[u8]> {
        let raw = *sections.get(&kind)?;
        if raw.len() != len {
            return None;
        }
        Some(raw)
    };

    let (Some(pos), Some(h_vert), Some(h_next), Some(f_half), Some(f_len)) = (
        read_f64s(SEC_POSITION, v * 3),
        read_i32s(SEC_HALF_VERTEX, h),
        read_i32s(SEC_HALF_NEXT, h),
        read_i32s(SEC_FACE_HALF, f),
        read_i32s(SEC_FACE_LENGTH, f),
    ) else {
        return Err(invalid("missing section", "{}".to_string()));
    };
    let (Some(material), Some(label), Some(role), Some(flags), Some(tags), Some(edge_flags)) = (
        read_i32s(SEC_FACE_MATERIAL, f),
        read_i32s(SEC_FACE_LABEL, f),
        read_i32s(SEC_FACE_ROLE, f),
        read_u8s(SEC_FACE_FLAGS, f),
        read_u32s(SEC_FACE_TAGS, f * tag_words),
        read_u8s(SEC_EDGE_FLAGS, h / 2),
    ) else {
        return Err(invalid("missing attribute section", "{}".to_string()));
    };

    for (i, &val) in pos.iter().enumerate() {
        if !val.is_finite() {
            return Err(invalid("finite positions", format!("{{\"index\":{i}}}")));
        }
    }
    for i in 0..h {
        let to = h_vert[i];
        let next = h_next[i];
        if to < 0 || (to as usize) >= v {
            return Err(invalid("half-edge vertex", format!("{{\"half\":{i}}}")));
        }
        if next < -1 || (next >= 0 && (next as usize) >= h) {
            return Err(invalid("half-edge link", format!("{{\"half\":{i}}}")));
        }
    }
    let mut used = 0usize;
    for i in 0..f {
        let len = f_len[i];
        let half = f_half[i];
        if len < 3 || half < 0 || (half as usize) >= h {
            return Err(invalid("face loop", format!("{{\"face\":{i}}}")));
        }
        used += len as usize;
        if used > h {
            return Err(invalid(
                "face lengths exceed half-edges",
                format!("{{\"face\":{i}}}"),
            ));
        }
        if material[i] < 0
            || (material[i] as usize) >= strings.materials.len()
            || label[i] < 0
            || (label[i] as usize) >= strings.labels.len()
            || role[i] < 0
            || (role[i] as usize) >= strings.roles.len()
        {
            return Err(invalid("name index", format!("{{\"face\":{i}}}")));
        }
    }
    let spare = strings.tags.len() % 32;
    let spare_mask: u32 = if spare == 0 {
        0
    } else {
        !((1u32 << spare) - 1)
    };
    for i in 0..f {
        if (tags[i * tag_words + tag_words - 1] & spare_mask) != 0 {
            return Err(invalid("tag bits", format!("{{\"face\":{i}}}")));
        }
    }

    let mut mesh = EditMesh::new();
    mesh.tag_names = strings.tags;
    mesh.label_names = strings.labels;
    mesh.role_names = strings.roles;
    mesh.material_names = strings.materials;
    mesh.tag_words = tag_words;
    mesh.patch_count = strings.patch_count;

    for i in 0..v {
        mesh.add_vertex(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2])
            .map_err(|_| invalid("vertex replay", format!("{{\"vertex\":{i}}}")))?;
    }
    for face in 0..f {
        let len = f_len[face] as usize;
        let mut loop_verts = Vec::with_capacity(len);
        let mut half = f_half[face];
        for _ in 0..len {
            if half < 0 {
                return Err(invalid("face loop", format!("{{\"face\":{face}}}")));
            }
            loop_verts.push(h_vert[half as usize]);
            half = h_next[half as usize];
        }
        let added = mesh
            .add_face(&loop_verts, material[face])
            .map_err(|_| invalid("face replay", format!("{{\"face\":{face}}}")))?;
        if added as usize != face {
            return Err(invalid("face order", format!("{{\"face\":{face}}}")));
        }
        mesh.f_label[face] = label[face];
        mesh.f_role[face] = role[face];
        mesh.f_flags[face] = flags[face];
        for w in 0..tag_words {
            mesh.f_tags[face * mesh.tag_words + w] = tags[face * tag_words + w];
        }
    }
    if mesh.half_high_water as usize != h {
        return Err(invalid("edge replay", "{}".to_string()));
    }
    for i in 0..h {
        if mesh.h_vert[i] != h_vert[i] {
            return Err(invalid("half-edge order", format!("{{\"half\":{i}}}")));
        }
    }
    mesh.e_flags[..h / 2].copy_from_slice(edge_flags);

    for (idx, kind) in CornerChannelKind::ALL.iter().copied().enumerate() {
        let vk = SEC_CHANNEL_VALUES + idx as u32;
        let sk = SEC_CHANNEL_SET + idx as u32;
        let has_v = sections.contains_key(&vk);
        let has_s = sections.contains_key(&sk);
        if has_v != has_s {
            return Err(invalid(
                "channel pair",
                format!("{{\"channel\":\"{}\"}}", kind.name()),
            ));
        }
        if !has_v {
            continue;
        }
        let dim = kind.dim();
        let raw_v = sections[&vk];
        let raw_s = sections[&sk];
        if raw_v.len() != h * dim * 4 || raw_s.len() != h {
            return Err(invalid(
                "channel length",
                format!("{{\"channel\":\"{}\"}}", kind.name()),
            ));
        }
        let mut any_set = false;
        let mut vals = Vec::with_capacity(h * dim);
        for i in 0..(h * dim) {
            vals.push(read_f32_le(raw_v, i * 4));
        }
        for i in 0..h {
            if raw_s[i] == 0 {
                continue;
            }
            any_set = true;
            if require_finite_corners {
                for k in 0..dim {
                    if !vals[i * dim + k].is_finite() {
                        return Err(invalid(
                            "finite corner values",
                            format!("{{\"channel\":\"{}\"}}", kind.name()),
                        ));
                    }
                }
            }
        }
        if any_set {
            for i in 0..h {
                if raw_s[i] != 0 {
                    mesh.set_corner(kind, i as i32, &vals[i * dim..(i + 1) * dim]);
                }
            }
        }
    }
    mesh.patch_count = mesh.domain_patch_count();
    let _ = NONE;
    Ok(mesh)
}

#[inline]
const fn align16(n: usize) -> usize {
    (n + 15) & !15
}

fn push_json_escaped(out: &mut String, s: &str) {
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
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn push_json_string_array(out: &mut String, items: &[String]) {
    out.push('[');
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_json_escaped(out, item);
    }
    out.push(']');
}

fn encode_strings_json(
    tags: &[String],
    labels: &[String],
    roles: &[String],
    materials: &[String],
    tag_words: usize,
    patch_count: u32,
) -> Vec<u8> {
    let mut out = String::from("{\"tags\":");
    push_json_string_array(&mut out, tags);
    out.push_str(",\"labels\":");
    push_json_string_array(&mut out, labels);
    out.push_str(",\"roles\":");
    push_json_string_array(&mut out, roles);
    out.push_str(",\"materials\":");
    push_json_string_array(&mut out, materials);
    out.push_str(",\"tagWords\":");
    out.push_str(&tag_words.to_string());
    if patch_count > 0 {
        out.push_str(",\"patchCount\":");
        out.push_str(&patch_count.to_string());
    }
    out.push('}');
    out.into_bytes()
}

struct EncodedSection {
    kind: u32,
    elem_size: u32,
    elem_count: u32,
    bytes: Vec<u8>,
}

fn encode_f64s(slice: &[f64], count: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(count * 8);
    for i in 0..count {
        out.extend_from_slice(&slice.get(i).copied().unwrap_or(0.0).to_le_bytes());
    }
    out
}

fn encode_i32s(slice: &[i32], count: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(count * 4);
    for i in 0..count {
        out.extend_from_slice(&slice.get(i).copied().unwrap_or(0).to_le_bytes());
    }
    out
}

fn encode_u32s(slice: &[u32], count: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(count * 4);
    for i in 0..count {
        out.extend_from_slice(&slice.get(i).copied().unwrap_or(0).to_le_bytes());
    }
    out
}

fn encode_f32s(slice: &[f32], count: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(count * 4);
    for i in 0..count {
        out.extend_from_slice(&slice.get(i).copied().unwrap_or(0.0).to_le_bytes());
    }
    out
}

fn encode_u8s(slice: &[u8], count: usize) -> Vec<u8> {
    let mut out = vec![0u8; count];
    let n = count.min(slice.len());
    out[..n].copy_from_slice(&slice[..n]);
    out
}

fn write_u16_le(buf: &mut [u8], off: usize, v: u16) {
    buf[off..off + 2].copy_from_slice(&v.to_le_bytes());
}

fn write_u32_le(buf: &mut [u8], off: usize, v: u32) {
    buf[off..off + 4].copy_from_slice(&v.to_le_bytes());
}

/// Encode an `EditMesh` using optional JSON name-table overrides (`{"tags":...,"labels":...,"roles":...,"materials":...,"tagWords":N}`),
/// or the mesh's own name tables when `names_json` is empty or `"{}"`.
pub fn encode_fxem_with_names_json(
    mesh: &EditMesh,
    names_json: &str,
) -> Result<Vec<u8>, BevelError> {
    let trimmed = names_json.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        return Ok(encode_fxem(mesh, &FxemNames::from_mesh(mesh)));
    }
    let parsed = parse_strings(trimmed.as_bytes())
        .ok_or_else(|| invalid("strings section", "{}".to_string()))?;
    let names = FxemNames {
        tags: parsed.tags,
        labels: parsed.labels,
        roles: parsed.roles,
        materials: parsed.materials,
        tag_words: parsed.tag_words,
        patch_count: parsed.patch_count,
    };
    Ok(encode_fxem(mesh, &names))
}

/// Encode an `EditMesh` and its `FxemNames` into canonical FXEM v1 binary format matching
/// `fxem.ts:encodeSnapshot` byte-for-byte. Always runs canonical compaction so edit history,
/// free-list reuse, unreferenced vertices, and unused names never leak into the snapshot or
/// break `decodeChecked`'s half-edge replay order invariant.
pub fn encode_fxem(mesh: &EditMesh, names: &FxemNames) -> Vec<u8> {
    let (src_tags, src_labels, src_roles, src_materials) = resolve_fxem_names(mesh, names);
    let compacted =
        compact_edit_mesh_with_names(mesh, src_tags, src_labels, src_roles, src_materials);
    encode_fxem_body(&compacted.mesh)
}

/// Encode `mesh` into FXEM v1 bytes preserving exact vertex/face creation order when all free
/// lists are empty (matching `fxem.ts:encodeDenseSnapshotWithMaps`), falling back to canonical
/// compaction when free lists are non-empty. Used when companion metadata (e.g. `QuadResult::face_ranges`
/// or `FieldQuadsResult` row prefixes) indexes faces in creation order.
pub fn encode_fxem_dense(mesh: &EditMesh, names: &FxemNames) -> Vec<u8> {
    if mesh.free_vertices.is_empty() && mesh.free_edges.is_empty() && mesh.free_faces.is_empty() {
        return encode_fxem_body(mesh);
    }
    encode_fxem(mesh, names)
}

fn resolve_fxem_names<'a>(
    mesh: &'a EditMesh,
    names: &'a FxemNames,
) -> (&'a [String], &'a [String], &'a [String], &'a [String]) {
    static DEFAULT_EMPTY: std::sync::OnceLock<[String; 1]> = std::sync::OnceLock::new();
    static DEFAULT_MAT: std::sync::OnceLock<[String; 1]> = std::sync::OnceLock::new();
    let default_empty = DEFAULT_EMPTY.get_or_init(|| [String::new()]);
    let default_mat = DEFAULT_MAT.get_or_init(|| ["Default".to_string()]);
    let all_empty = names.tags.is_empty()
        && names.labels.is_empty()
        && names.roles.is_empty()
        && names.materials.is_empty();

    let src_tags: &[String] = if all_empty {
        &mesh.tag_names
    } else {
        &names.tags
    };
    let src_labels: &[String] = if !names.labels.is_empty() {
        &names.labels
    } else if !mesh.label_names.is_empty() {
        &mesh.label_names
    } else {
        default_empty
    };
    let src_roles: &[String] = if !names.roles.is_empty() {
        &names.roles
    } else if !mesh.role_names.is_empty() {
        &mesh.role_names
    } else {
        default_empty
    };
    let src_materials: &[String] = if !names.materials.is_empty() {
        &names.materials
    } else if !mesh.material_names.is_empty() {
        &mesh.material_names
    } else {
        default_mat
    };
    (src_tags, src_labels, src_roles, src_materials)
}

fn encode_fxem_body(m: &EditMesh) -> Vec<u8> {
    let tags: &[String] = &m.tag_names;
    let labels: &[String] = &m.label_names;
    let roles: &[String] = &m.role_names;
    let materials: &[String] = &m.material_names;
    let tag_words = m.tag_words;

    let v = m.vertex_high_water as usize;
    let h = m.half_high_water as usize;
    let f = m.face_high_water as usize;

    let face_tags_bytes = encode_u32s(&m.f_tags, f * tag_words);

    let mut sections: Vec<EncodedSection> =
        Vec::with_capacity(13 + 2 * CornerChannelKind::ALL.len());
    sections.push(EncodedSection {
        kind: SEC_POSITION,
        elem_size: 8,
        elem_count: (v * 3) as u32,
        bytes: encode_f64s(&m.pos, v * 3),
    });
    sections.push(EncodedSection {
        kind: SEC_HALF_VERTEX,
        elem_size: 4,
        elem_count: h as u32,
        bytes: encode_i32s(&m.h_vert, h),
    });
    sections.push(EncodedSection {
        kind: SEC_HALF_NEXT,
        elem_size: 4,
        elem_count: h as u32,
        bytes: encode_i32s(&m.h_next, h),
    });
    sections.push(EncodedSection {
        kind: SEC_HALF_FACE,
        elem_size: 4,
        elem_count: h as u32,
        bytes: encode_i32s(&m.h_face, h),
    });
    sections.push(EncodedSection {
        kind: SEC_EDGE_FLAGS,
        elem_size: 1,
        elem_count: (h / 2) as u32,
        bytes: encode_u8s(&m.e_flags, h / 2),
    });
    sections.push(EncodedSection {
        kind: SEC_FACE_HALF,
        elem_size: 4,
        elem_count: f as u32,
        bytes: encode_i32s(&m.f_half, f),
    });
    sections.push(EncodedSection {
        kind: SEC_FACE_LENGTH,
        elem_size: 4,
        elem_count: f as u32,
        bytes: encode_i32s(&m.f_len, f),
    });
    sections.push(EncodedSection {
        kind: SEC_FACE_MATERIAL,
        elem_size: 4,
        elem_count: f as u32,
        bytes: encode_i32s(&m.f_material, f),
    });
    sections.push(EncodedSection {
        kind: SEC_FACE_LABEL,
        elem_size: 4,
        elem_count: f as u32,
        bytes: encode_i32s(&m.f_label, f),
    });
    sections.push(EncodedSection {
        kind: SEC_FACE_ROLE,
        elem_size: 4,
        elem_count: f as u32,
        bytes: encode_i32s(&m.f_role, f),
    });
    sections.push(EncodedSection {
        kind: SEC_FACE_FLAGS,
        elem_size: 1,
        elem_count: f as u32,
        bytes: encode_u8s(&m.f_flags, f),
    });
    sections.push(EncodedSection {
        kind: SEC_FACE_TAGS,
        elem_size: 4,
        elem_count: (f * tag_words) as u32,
        bytes: face_tags_bytes,
    });

    for (idx, _kind) in CornerChannelKind::ALL.iter().enumerate() {
        let Some(ch) = m.channels[idx].as_ref() else {
            continue;
        };
        sections.push(EncodedSection {
            kind: SEC_CHANNEL_VALUES + idx as u32,
            elem_size: 4,
            elem_count: (h * ch.dim) as u32,
            bytes: encode_f32s(&ch.values, h * ch.dim),
        });
        sections.push(EncodedSection {
            kind: SEC_CHANNEL_SET + idx as u32,
            elem_size: 1,
            elem_count: h as u32,
            bytes: encode_u8s(&ch.set, h),
        });
    }

    let strings_bytes = encode_strings_json(
        tags,
        labels,
        roles,
        materials,
        tag_words,
        m.domain_patch_count(),
    );
    sections.push(EncodedSection {
        kind: SEC_STRINGS,
        elem_size: 1,
        elem_count: strings_bytes.len() as u32,
        bytes: strings_bytes,
    });

    let mut offset = align16(HEADER_BYTES + sections.len() * ENTRY_BYTES);
    let mut starts = Vec::with_capacity(sections.len());
    for sec in &sections {
        starts.push(offset);
        offset = align16(offset + sec.bytes.len());
    }

    let mut bytes = vec![0u8; offset];
    write_u32_le(&mut bytes, 0, MAGIC);
    write_u16_le(&mut bytes, 4, FXEM_VERSION);
    write_u32_le(&mut bytes, 8, v as u32);
    write_u32_le(&mut bytes, 12, h as u32);
    write_u32_le(&mut bytes, 16, f as u32);
    write_u32_le(&mut bytes, 20, sections.len() as u32);

    for (i, (sec, start)) in sections.iter().zip(starts.iter().copied()).enumerate() {
        let entry = HEADER_BYTES + i * ENTRY_BYTES;
        write_u32_le(&mut bytes, entry, sec.kind);
        write_u32_le(&mut bytes, entry + 4, sec.elem_size);
        write_u32_le(&mut bytes, entry + 8, sec.elem_count);
        write_u32_le(&mut bytes, entry + 12, start as u32);
        write_u32_le(&mut bytes, entry + 16, sec.bytes.len() as u32);
        bytes[start..start + sec.bytes.len()].copy_from_slice(&sec.bytes);
    }

    bytes
}

/// Encode per-corner UVs (`f32` LE pairs) in `mesh.faces()` x `mesh.face_halves(f)` order.
pub fn encode_corner_uvs(mesh: &EditMesh, mut uv_of: impl FnMut(i32) -> [f64; 2]) -> Vec<u8> {
    let faces = mesh.faces();
    let mut corners = 0usize;
    for &f in &faces {
        corners += mesh.f_len[f as usize] as usize;
    }
    let mut out = Vec::with_capacity(corners * 8);
    for &f in &faces {
        for h in mesh.face_halves(f) {
            let uv = uv_of(h);
            out.extend_from_slice(&(uv[0] as f32).to_le_bytes());
            out.extend_from_slice(&(uv[1] as f32).to_le_bytes());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::{EDGE_SEAM, EDGE_SHARP, FACE_EDGE_ROUND, FACE_FLOAT, FACE_MIRRORED};
    use crate::ops::primitives::{append_box, Attribution};

    #[test]
    fn empty_mesh_round_trip_and_header_layout() {
        let mesh = EditMesh::new();
        let names = FxemNames::from_mesh(&mesh);
        let bytes = encode_fxem(&mesh, &names);

        assert_eq!(&bytes[0..4], b"FXEM");
        assert_eq!(read_u16_le(&bytes, 4), FXEM_VERSION);
        assert_eq!(read_u16_le(&bytes, 6), 0);
        assert_eq!(read_u32_le(&bytes, 8), 0);
        assert_eq!(read_u32_le(&bytes, 12), 0);
        assert_eq!(read_u32_le(&bytes, 16), 0);
        assert_eq!(read_u32_le(&bytes, 20), 13);
        assert!(bytes[24..64].iter().all(|&b| b == 0));
        assert_eq!(bytes.len() % 16, 0);

        let (decoded, decoded_names) = decode_fxem_with_names(&bytes).unwrap();
        assert_eq!(decoded.vertex_count(), 0);
        assert_eq!(decoded.face_count(), 0);
        assert_eq!(decoded.edge_count(), 0);
        assert_eq!(decoded_names, names);
        assert_eq!(encode_fxem(&decoded, &decoded_names), bytes);
    }

    #[test]
    fn box_with_attributes_flags_channels_and_escaped_strings_round_trips_byte_for_byte() {
        let mut mesh = EditMesh::new();
        let faces = append_box(
            &mut mesh,
            [2.0, 3.0, 4.0],
            [1, 1, 1],
            [0.5, -1.0, 2.0],
            Attribution::default(),
        )
        .unwrap();
        assert_eq!(faces.len(), 6);

        // Create >32 used tags to exercise multi-word face tags (tag_words = 2) and JSON string escaping.
        let quoted_tag = "tag\"quoted\\slash\nline";
        for i in 0..34 {
            let name = if i == 33 {
                quoted_tag.to_string()
            } else {
                format!("tag_{i:02}")
            };
            let tid = mesh.tag_index(&name, true);
            mesh.add_tag(faces[0], tid);
            if i == 33 {
                mesh.add_tag(faces[5], tid);
            }
        }
        assert_eq!(mesh.tag_words, 2);

        let lbl = mesh.name_index_label("panel\"A");
        let role = mesh.name_index_role("rim\\edge");
        let mat = mesh.name_index_material("steel");
        mesh.f_label[faces[1] as usize] = lbl;
        mesh.f_role[faces[2] as usize] = role;
        mesh.f_material[faces[3] as usize] = mat;
        mesh.f_flags[faces[0] as usize] = FACE_MIRRORED | FACE_EDGE_ROUND;
        mesh.f_flags[faces[4] as usize] = FACE_FLOAT | (1 << crate::mesh::FACE_ROLE_SHIFT);

        mesh.e_flags[0] = EDGE_SHARP;
        mesh.e_flags[1] = EDGE_SEAM | EDGE_SHARP;

        // Populate uv0 (partial), uv1 (partial), and color (4-component) channels.
        let h0 = mesh.face_halves(faces[0]);
        for (k, &h) in h0.iter().enumerate() {
            mesh.set_corner(CornerChannelKind::Uv0, h, &[k as f32 * 0.25, 0.75]);
            mesh.set_corner(
                CornerChannelKind::Color,
                h,
                &[0.1 * k as f32, 0.2, 0.3, 1.0],
            );
        }
        let h1 = mesh.face_halves(faces[1]);
        mesh.set_corner(CornerChannelKind::Uv1, h1[0], &[0.5, 0.5]);

        let names = FxemNames::from_mesh(&mesh);
        assert_eq!(names.tag_words, 2);
        let bytes = encode_fxem(&mesh, &names);

        // Verify exact section count: 12 core + 3 channels * 2 + 1 strings = 19.
        assert_eq!(&bytes[0..4], b"FXEM");
        assert_eq!(read_u16_le(&bytes, 4), 1);
        assert_eq!(read_u32_le(&bytes, 8), 8);
        assert_eq!(read_u32_le(&bytes, 12), 24);
        assert_eq!(read_u32_le(&bytes, 16), 6);
        assert_eq!(read_u32_le(&bytes, 20), 19);
        assert_eq!(bytes.len() % 16, 0);

        for i in 0..19 {
            let entry = HEADER_BYTES + i * ENTRY_BYTES;
            let start = read_u32_le(&bytes, entry + 12) as usize;
            let len = read_u32_le(&bytes, entry + 16) as usize;
            assert_eq!(start % 16, 0);
            assert!(start + len <= bytes.len());
            assert_eq!(read_u32_le(&bytes, entry + 20), 0);
        }

        let (decoded, decoded_names) = decode_fxem_with_names(&bytes).unwrap();
        assert_eq!(decoded_names.tag_words, 2);
        assert_eq!(decoded_names.tags.len(), 34);
        assert_eq!(decoded_names.labels, vec!["", "panel\"A"]);
        assert_eq!(decoded_names.roles, vec!["", "rim\\edge"]);
        assert_eq!(decoded_names.materials, vec!["Default", "steel"]);
        assert_eq!(decoded.vertex_count(), 8);
        assert_eq!(decoded.face_count(), 6);
        assert_eq!(decoded.edge_count(), 12);
        assert_eq!(
            decoded
                .faces()
                .iter()
                .filter(|&&f| decoded.f_label[f as usize] == 1)
                .count(),
            1
        );
        assert_eq!(
            decoded
                .faces()
                .iter()
                .filter(|&&f| decoded.f_role[f as usize] == 1)
                .count(),
            1
        );
        assert_eq!(
            decoded
                .faces()
                .iter()
                .filter(|&&f| decoded.f_material[f as usize] == 1)
                .count(),
            1
        );
        assert_eq!(
            decoded
                .faces()
                .iter()
                .filter(|&&f| decoded.f_flags[f as usize] == (FACE_MIRRORED | FACE_EDGE_ROUND))
                .count(),
            1
        );
        assert_eq!(
            decoded
                .faces()
                .iter()
                .filter(|&&f| decoded.f_flags[f as usize]
                    == (FACE_FLOAT | (1 << crate::mesh::FACE_ROLE_SHIFT)))
                .count(),
            1
        );
        assert_eq!(
            decoded
                .e_flags
                .iter()
                .filter(|&&fl| fl == EDGE_SHARP)
                .count(),
            1
        );
        assert_eq!(
            decoded
                .e_flags
                .iter()
                .filter(|&&fl| fl == (EDGE_SEAM | EDGE_SHARP))
                .count(),
            1
        );
        let quoted_tid = decoded_names
            .tags
            .iter()
            .position(|t| t == quoted_tag)
            .expect("quoted tag present") as i32;
        assert_eq!(
            decoded
                .faces()
                .iter()
                .filter(|&&f| decoded.has_tag(f, quoted_tid))
                .count(),
            2
        );
        let uv0_count = (0..decoded.half_high_water)
            .filter(|&h| decoded.corner(CornerChannelKind::Uv0, h).is_some())
            .count();
        let uv1_count = (0..decoded.half_high_water)
            .filter(|&h| decoded.corner(CornerChannelKind::Uv1, h) == Some(&[0.5f32, 0.5][..]))
            .count();
        let color_count = (0..decoded.half_high_water)
            .filter(|&h| decoded.corner(CornerChannelKind::Color, h).is_some())
            .count();
        assert_eq!(uv0_count, 4);
        assert_eq!(uv1_count, 1);
        assert_eq!(color_count, 4);

        // Byte-for-byte idempotence across encode -> decode -> encode.
        let reencoded = encode_fxem(&decoded, &decoded_names);
        assert_eq!(reencoded, bytes);
    }

    #[test]
    fn mesh_with_free_list_holes_encodes_and_decodes_cleanly() {
        let mut mesh = EditMesh::new();
        let faces = append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        mesh.remove_face(faces[0]);
        assert!(!mesh.free_faces.is_empty());

        let bytes = encode_fxem(&mesh, &FxemNames::default());
        let (decoded, names) = decode_fxem_with_names(&bytes).unwrap();
        assert_eq!(decoded.face_count(), 5);
        assert_eq!(decoded.vertex_count(), 8);
        assert_eq!(names.materials, vec!["Default".to_string()]);
    }

    #[test]
    fn reused_free_slots_with_empty_free_lists_encode_to_valid_canonical_fxem() {
        let mut fresh = EditMesh::new();
        append_box(
            &mut fresh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();

        let mut edited = EditMesh::new();
        let faces = append_box(
            &mut edited,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        // Remove faces in non-monotonic order and re-add them so free lists become empty again
        // while face/half-edge allocation order diverges from canonical `add_face(0..f)` replay.
        let loop0 = edited.face_vertices(faces[0]);
        let loop2 = edited.face_vertices(faces[2]);
        let loop4 = edited.face_vertices(faces[4]);
        edited.remove_face(faces[0]);
        edited.remove_face(faces[2]);
        edited.remove_face(faces[4]);
        edited.add_face(&loop4, 0).unwrap();
        edited.add_face(&loop0, 0).unwrap();
        edited.add_face(&loop2, 0).unwrap();
        assert!(edited.free_vertices.is_empty());
        assert!(edited.free_edges.is_empty());
        assert!(edited.free_faces.is_empty());

        let edited_bytes = encode_fxem(&edited, &FxemNames::default());
        let fresh_bytes = encode_fxem(&fresh, &FxemNames::default());
        assert_eq!(edited_bytes, fresh_bytes);

        let decoded = decode_fxem(&edited_bytes).unwrap();
        assert_eq!(decoded.face_count(), 6);
        assert_eq!(decoded.edge_count(), 12);
    }

    #[test]
    fn external_name_tables_prune_unused_entries_and_drop_orphan_vertices() {
        let mut mesh = EditMesh::new();
        let _orphan = mesh.add_vertex(99.0, 99.0, 99.0).unwrap();
        let faces = append_box(
            &mut mesh,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        // Simulate RustEditMeshStore: numeric indices live on `mesh` while strings arrive via `FxemNames`.
        mesh.f_label[faces[0] as usize] = 2;
        mesh.f_role[faces[1] as usize] = 2;
        mesh.f_material[faces[2] as usize] = 2;
        mesh.add_tag(faces[0], 2);
        mesh.add_tag(faces[0], 0);

        let external = FxemNames {
            tags: vec!["z_tag".into(), "unused_tag".into(), "a_tag".into()],
            labels: vec!["".into(), "unused_lbl".into(), "kept_lbl".into()],
            roles: vec!["".into(), "unused_role".into(), "kept_role".into()],
            materials: vec!["Default".into(), "unused_mat".into(), "kept_mat".into()],
            tag_words: 1,
            patch_count: 0,
        };

        let bytes = encode_fxem(&mesh, &external);
        let (decoded, decoded_names) = decode_fxem_with_names(&bytes).unwrap();
        assert_eq!(decoded.vertex_count(), 8);
        assert_eq!(decoded_names.tags, vec!["a_tag", "z_tag"]);
        assert_eq!(decoded_names.labels, vec!["", "kept_lbl"]);
        assert_eq!(decoded_names.roles, vec!["", "kept_role"]);
        assert_eq!(decoded_names.materials, vec!["Default", "kept_mat"]);
        assert_eq!(encode_fxem(&decoded, &decoded_names), bytes);
    }
}
