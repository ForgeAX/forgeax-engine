//! Strict FXEM v1 binary snapshot decoder and corner-UV binary encoder matching `fxem.ts`.

use std::collections::BTreeMap;

use crate::mesh::{CornerChannelKind, EditMesh, NONE};
use crate::ops::bevel_full::BevelError;

pub const FXEM_VERSION: u16 = 1;
const MAGIC: u32 = 0x4d45_5846; // "FXEM" little-endian
const HEADER_BYTES: usize = 64;
const ENTRY_BYTES: usize = 24;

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
        k if (SEC_CHANNEL_VALUES..SEC_CHANNEL_VALUES + 9).contains(&k) => Some(4),
        k if (SEC_CHANNEL_SET..SEC_CHANNEL_SET + 9).contains(&k) => Some(1),
        _ => None,
    }
}

struct StringsSection {
    tags: Vec<String>,
    labels: Vec<String>,
    roles: Vec<String>,
    materials: Vec<String>,
    tag_words: usize,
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
        std::str::from_utf8(&self.s[start..self.i]).ok()?.parse().ok()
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
    })
}

/// Decode a canonical FXEM v1 snapshot into an `EditMesh` with full validation.
pub fn decode_fxem(bytes: &[u8]) -> Result<EditMesh, BevelError> {
    decode_fxem_inner(bytes, true)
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
    let _ = NONE;
    Ok(mesh)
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
