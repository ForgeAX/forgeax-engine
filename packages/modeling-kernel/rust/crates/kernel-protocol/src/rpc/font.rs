//! Stateless zero-copy C-ABI WASM exports for TrueType SFNT parsing, glyph queries,
//! quadratic Bezier contour flattening, and in-process `region2d` text layout.

use crate::rpc::pack_rpc_reply;
use crate::wire::BinReader;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::font::{
    json_escape, parse_truetype_font, FontMetadata, FontRegionOptions, GlyphInfo, TextAlign,
    TextDirection,
};
use forgeax_modeling_kernel::ops::region2d::{encode_region, region_bounds, Point2};

const OPTS_HEADER_LEN: usize = 40;
const FLAG_HAS_SIZE: u8 = 1 << 0;
const FLAG_HAS_TRACKING: u8 = 1 << 1;
const FLAG_HAS_LINE_SPACING: u8 = 1 << 2;
const FLAG_HAS_TOLERANCE: u8 = 1 << 3;

fn fmt_f64(v: f64) -> String {
    if !v.is_finite() {
        "null".to_string()
    } else if v == 0.0 {
        "0".to_string()
    } else {
        format!("{v}")
    }
}

fn serialize_metadata(meta: &FontMetadata) -> Vec<u8> {
    format!(
        "{{\"unitsPerEm\":{},\"glyphCount\":{},\"variable\":{},\"hasVerticalMetrics\":{},\"ascender\":{},\"descender\":{},\"lineGap\":{}}}",
        meta.units_per_em,
        meta.glyph_count,
        meta.variable,
        meta.has_vertical_metrics,
        meta.ascender,
        meta.descender,
        meta.line_gap,
    )
    .into_bytes()
}

fn serialize_glyph_info(info: &GlyphInfo) -> Vec<u8> {
    let bounds_json = match info.bounds {
        Some([x0, y0, x1, y1]) => format!("[{x0},{y0},{x1},{y1}]"),
        None => "null".to_string(),
    };
    format!(
        "{{\"advance\":{},\"verticalAdvance\":{},\"verticalOrigin\":{},\"bounds\":{}}}",
        info.advance, info.vertical_advance, info.vertical_origin, bounds_json
    )
    .into_bytes()
}

fn pack_rings_binary(rings: &[Vec<Point2>]) -> Vec<u8> {
    let total_points: usize = rings.iter().map(Vec::len).sum();
    let mut out = Vec::with_capacity(4 + rings.len() * 4 + total_points * 16);
    out.extend_from_slice(&(rings.len() as u32).to_le_bytes());
    for ring in rings {
        out.extend_from_slice(&(ring.len() as u32).to_le_bytes());
        for p in ring {
            out.extend_from_slice(&p[0].to_le_bytes());
            out.extend_from_slice(&p[1].to_le_bytes());
        }
    }
    out
}

fn pack_json_and_payload(json: &str, payload: &[u8]) -> Vec<u8> {
    let jb = json.as_bytes();
    let mut out = Vec::with_capacity(4 + jb.len() + payload.len());
    out.extend_from_slice(&(jb.len() as u32).to_le_bytes());
    out.extend_from_slice(jb);
    out.extend_from_slice(payload);
    out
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

fn decode_region_opts(opts_bytes: &[u8]) -> Result<(FontRegionOptions, &str), KernelError> {
    if opts_bytes.len() < OPTS_HEADER_LEN {
        return Err(KernelError::invalid_value(
            "opts",
            "font region options packet shorter than 40-byte header",
        ));
    }
    let flags = opts_bytes[0];
    let direction = match opts_bytes[1] {
        0 => TextDirection::Horizontal,
        1 => TextDirection::Vertical,
        _ => {
            return Err(KernelError::invalid_value(
                "direction",
                "invalid font region direction code",
            ))
        }
    };
    let align = match opts_bytes[2] {
        0 => TextAlign::Start,
        1 => TextAlign::Center,
        _ => {
            return Err(KernelError::invalid_value(
                "align",
                "invalid font region align code",
            ))
        }
    };
    let raw_size = read_f64_le(opts_bytes, 4);
    let raw_tracking = read_f64_le(opts_bytes, 12);
    let raw_line_spacing = read_f64_le(opts_bytes, 20);
    let raw_tolerance = read_f64_le(opts_bytes, 28);
    let text_len = u32::from_le_bytes([
        opts_bytes[36],
        opts_bytes[37],
        opts_bytes[38],
        opts_bytes[39],
    ]) as usize;
    let text_end = OPTS_HEADER_LEN
        .checked_add(text_len)
        .ok_or_else(|| KernelError::invalid_value("text", "text length overflow"))?;
    if text_end > opts_bytes.len() {
        return Err(KernelError::invalid_value(
            "text",
            "truncated utf-8 text payload in font region options packet",
        ));
    }
    let text = std::str::from_utf8(&opts_bytes[OPTS_HEADER_LEN..text_end])
        .map_err(|_| KernelError::invalid_value("text", "invalid utf-8 text"))?;
    let options = FontRegionOptions {
        size: if (flags & FLAG_HAS_SIZE) != 0 {
            Some(raw_size)
        } else {
            None
        },
        direction,
        tracking: if (flags & FLAG_HAS_TRACKING) != 0 {
            Some(raw_tracking)
        } else {
            None
        },
        line_spacing: if (flags & FLAG_HAS_LINE_SPACING) != 0 {
            Some(raw_line_spacing)
        } else {
            None
        },
        align,
        tolerance: if (flags & FLAG_HAS_TOLERANCE) != 0 {
            Some(raw_tolerance)
        } else {
            None
        },
    };
    Ok((options, text))
}

fn run_font_parse(bytes: &[u8]) -> (i32, Vec<u8>) {
    match parse_truetype_font(bytes) {
        Ok(font) => (0, serialize_metadata(&font.metadata())),
        Err(fe) => (1, fe.to_json().into_bytes()),
    }
}

fn run_font_glyph_id(bytes: &[u8], codepoint: u32) -> (i32, Vec<u8>) {
    let res = parse_truetype_font(bytes).and_then(|font| font.glyph_id(codepoint));
    match res {
        Ok(gid) => (0, format!("{{\"glyphId\":{gid}}}").into_bytes()),
        Err(fe) => (1, fe.to_json().into_bytes()),
    }
}

fn run_font_glyph_info(bytes: &[u8], glyph_id: i32) -> (i32, Vec<u8>) {
    let res = parse_truetype_font(bytes).and_then(|font| font.glyph_info(glyph_id));
    match res {
        Ok(info) => (0, serialize_glyph_info(&info)),
        Err(fe) => (1, fe.to_json().into_bytes()),
    }
}

fn run_font_glyph_rings(bytes: &[u8], glyph_id: i32, tolerance: f64) -> (i32, Vec<u8>) {
    let res = parse_truetype_font(bytes).and_then(|font| font.glyph_rings(glyph_id, tolerance));
    match res {
        Ok(rings) => (0, pack_rings_binary(&rings)),
        Err(fe) => (1, fe.to_json().into_bytes()),
    }
}

fn run_font_region(bytes: &[u8], opts_bytes: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let (options, text) = decode_region_opts(opts_bytes)?;
    let res = parse_truetype_font(bytes).and_then(|font| font.font_region(text, &options));
    match res {
        Ok(out) => {
            let mut missing_json = String::from("[");
            for (i, ch) in out.missing.iter().enumerate() {
                if i > 0 {
                    missing_json.push(',');
                }
                missing_json.push_str(&json_escape(ch));
            }
            missing_json.push(']');
            let bounds_json = match region_bounds(&out.region) {
                Some([x0, y0, x1, y1]) => format!(
                    "[{},{},{},{}]",
                    fmt_f64(x0),
                    fmt_f64(y0),
                    fmt_f64(x1),
                    fmt_f64(y1)
                ),
                None => "null".to_string(),
            };
            let meta_json = format!(
                "{{\"missing\":{},\"shapeCount\":{},\"bounds\":{}}}",
                missing_json,
                out.region.len(),
                bounds_json
            );
            let region_bytes = encode_region(&out.region);
            Ok((0, pack_json_and_payload(&meta_json, &region_bytes)))
        }
        Err(fe) => Ok((1, fe.to_json().into_bytes())),
    }
}

/// Dispatch `"rpc.font.*"` requests over `kernel-protocol`.
#[inline(never)]
pub fn dispatch(submethod: &str, payload: &[u8]) -> Result<Vec<u8>, KernelError> {
    match submethod {
        "parse" => {
            let (rc, blob) = run_font_parse(payload);
            Ok(pack_rpc_reply(rc, blob))
        }
        "glyph_id" => {
            let mut r = BinReader::new(payload);
            let codepoint = r.read_u32()?;
            let font_bytes = r.read_bytes(r.remaining())?;
            let (rc, blob) = run_font_glyph_id(font_bytes, codepoint);
            Ok(pack_rpc_reply(rc, blob))
        }
        "glyph_info" => {
            let mut r = BinReader::new(payload);
            let glyph_id = r.read_u32()? as i32;
            let font_bytes = r.read_bytes(r.remaining())?;
            let (rc, blob) = run_font_glyph_info(font_bytes, glyph_id);
            Ok(pack_rpc_reply(rc, blob))
        }
        "glyph_rings" => {
            let mut r = BinReader::new(payload);
            let glyph_id = r.read_u32()? as i32;
            let tolerance = r.read_f64()?;
            let font_bytes = r.read_bytes(r.remaining())?;
            let (rc, blob) = run_font_glyph_rings(font_bytes, glyph_id, tolerance);
            Ok(pack_rpc_reply(rc, blob))
        }
        "region" => {
            let mut r = BinReader::new(payload);
            let font_bytes = r.read_blob()?;
            let opts_bytes = r.read_bytes(r.remaining())?;
            let (rc, blob) = run_font_region(font_bytes, opts_bytes)?;
            Ok(pack_rpc_reply(rc, blob))
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown font RPC method 'rpc.font.{submethod}'"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_modeling_kernel::ops::region2d::decode_region;
    use std::path::PathBuf;

    fn encode_opts(
        text: &str,
        size: Option<f64>,
        direction: u8,
        tracking: Option<f64>,
        line_spacing: Option<f64>,
        align: u8,
        tolerance: Option<f64>,
    ) -> Vec<u8> {
        let mut flags = 0u8;
        if size.is_some() {
            flags |= FLAG_HAS_SIZE;
        }
        if tracking.is_some() {
            flags |= FLAG_HAS_TRACKING;
        }
        if line_spacing.is_some() {
            flags |= FLAG_HAS_LINE_SPACING;
        }
        if tolerance.is_some() {
            flags |= FLAG_HAS_TOLERANCE;
        }
        let tb = text.as_bytes();
        let mut out = Vec::with_capacity(OPTS_HEADER_LEN + tb.len());
        out.push(flags);
        out.push(direction);
        out.push(align);
        out.push(0);
        out.extend_from_slice(&size.unwrap_or(0.0).to_le_bytes());
        out.extend_from_slice(&tracking.unwrap_or(0.0).to_le_bytes());
        out.extend_from_slice(&line_spacing.unwrap_or(0.0).to_le_bytes());
        out.extend_from_slice(&tolerance.unwrap_or(0.0).to_le_bytes());
        out.extend_from_slice(&(tb.len() as u32).to_le_bytes());
        out.extend_from_slice(tb);
        out
    }

    fn subset_bytes() -> Option<Vec<u8>> {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../modeling/src/__tests__/fixtures/NotoSansSC-Bold-subset.ttf");
        std::fs::read(path).ok()
    }

    #[test]
    fn wasm_font_parse_error_cases() {
        let otto = [0x4f, 0x54, 0x54, 0x4f, 0, 0, 0, 0, 0, 0, 0, 0];
        let (rc, blob) = run_font_parse(&otto);
        assert_eq!(rc, 1);
        let err_json = String::from_utf8(blob).unwrap();
        assert!(err_json.contains("\"reason\":\"cff-outlines\""));
        assert!(err_json.contains("\"code\":\"model-capability-unavailable\""));

        let ttcf = [0x74, 0x74, 0x63, 0x66, 0, 0, 0, 0, 0, 0, 0, 0];
        let (rc, blob) = run_font_parse(&ttcf);
        assert_eq!(rc, 1);
        let err_json = String::from_utf8(blob).unwrap();
        assert!(err_json.contains("\"reason\":\"collection\""));
    }

    #[test]
    fn wasm_font_parse_glyph_and_region_roundtrip() {
        let Some(ttf) = subset_bytes() else {
            return;
        };

        // 1. Parse metadata
        let (rc, blob) = run_font_parse(&ttf);
        assert_eq!(rc, 0);
        let meta = String::from_utf8(blob).unwrap();
        assert!(meta.contains("\"unitsPerEm\":1000"));
        assert!(meta.contains("\"glyphCount\":54"));
        assert!(meta.contains("\"hasVerticalMetrics\":true"));
        assert!(meta.contains("\"ascender\":1160"));
        assert!(meta.contains("\"descender\":-288"));

        // 2. Glyph ID lookup
        let (rc, blob) = run_font_glyph_id(&ttf, '0' as u32);
        assert_eq!(rc, 0);
        let gid_json = String::from_utf8(blob).unwrap();
        let gid: i32 = gid_json
            .trim_start_matches("{\"glyphId\":")
            .trim_end_matches('}')
            .parse()
            .unwrap();
        assert!(gid > 0);

        // 3. Glyph info
        let (rc, blob) = run_font_glyph_info(&ttf, gid);
        assert_eq!(rc, 0);
        let info_json = String::from_utf8(blob).unwrap();
        assert!(info_json.contains("\"advance\":"));
        assert!(info_json.contains("\"bounds\":["));

        // Out-of-range glyph info -> rc = 1
        let (rc, blob) = run_font_glyph_info(&ttf, -1);
        assert_eq!(rc, 1);
        let oor_json = String::from_utf8(blob).unwrap();
        assert!(oor_json.contains("\"reason\":\"glyph-out-of-range\""));

        // 4. Glyph rings binary unpack
        let (rc, rings_blob) = run_font_glyph_rings(&ttf, gid, 0.01);
        assert_eq!(rc, 0);
        let ring_count = u32::from_le_bytes(rings_blob[0..4].try_into().unwrap());
        assert_eq!(ring_count, 2);

        // 5. Full font_region roundtrip (including missing char 'a')
        let opts = encode_opts("a0\u{5C71}a", Some(1.0), 0, None, None, 0, None);
        let (rc, blob) = run_font_region(&ttf, &opts).unwrap();
        assert_eq!(rc, 0);
        let json_len = u32::from_le_bytes(blob[0..4].try_into().unwrap()) as usize;
        let meta_str = std::str::from_utf8(&blob[4..4 + json_len]).unwrap();
        assert!(meta_str.contains("\"missing\":[\"a\"]"));
        let decoded = decode_region(&blob[4 + json_len..]).expect("valid canonical region bytes");
        assert!(decoded.len() >= 2);
        assert!(decoded.iter().any(|s| s.holes.len() == 1));

        // 6. Malformed options packet returns KernelError
        let short_opts = [0u8; 4];
        assert!(run_font_region(&ttf, &short_opts).is_err());

        // 7. Invalid NaN tolerance returns rc = 1 structured error
        let bad_opts = encode_opts("A", None, 0, None, None, 0, Some(f64::NAN));
        let (rc, blob) = run_font_region(&ttf, &bad_opts).unwrap();
        assert_eq!(rc, 1);
        let err_json = String::from_utf8(blob).unwrap();
        assert!(err_json.contains("\"code\":\"model-invalid-argument\""));
    }
}
