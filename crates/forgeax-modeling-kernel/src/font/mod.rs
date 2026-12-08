//! Pure-`std` TrueType SFNT font parser, quadratic Bezier contour flattener, and
//! in-process `region2d` glyph layout kernel.
//!
//! Matches `packages/modeling/src/font.ts` contract-for-contract: every binary read is
//! bounds-checked, unsupported containers/features fail with closed `FontErrorReason`
//! codes (CFF outlines, collections, variable fonts, point-matching composites, missing
//! vertical metrics), and overlapping contours are resolved in-process via
//! `crate::ops::region2d::run_region_shapes` using nonzero winding.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use crate::ops::bevel_full::BevelError;
use crate::ops::region2d::{
    run_region_shapes, signed_area, Point2, Region2, RegionJobParams, RegionOp, Shape2,
};
use crate::solve::sparse_full::WorkBudget;

/// Maximum nested composite glyph recursion depth.
pub const MAX_COMPOSITE_DEPTH: usize = 8;

/// Maximum flattened segments allowed per glyph outline extraction.
pub const SEGMENT_BUDGET: usize = 1 << 20;

/// Default region2d weld tolerance matching `packages/modeling/src/region2d.ts`.
const REGION_WELD_TOLERANCE: f64 = 1e-6;

/// Default region2d work budget matching `packages/modeling/src/compute/job.ts`.
const DEFAULT_REGION_WORK_BUDGET: f64 = 200_000_000.0;

const TAG_TTCF: u32 = 0x7474_6366;
const TAG_OTTO: u32 = 0x4f54_544f;
const TAG_TRUE: u32 = 0x7472_7565;
const TRUETYPE_VERSION: u32 = 0x0001_0000;
const HEAD_MAGIC: u32 = 0x5f0f_3cf5;

const ARGS_ARE_WORDS: u16 = 0x0001;
const ARGS_ARE_XY: u16 = 0x0002;
const WE_HAVE_A_SCALE: u16 = 0x0008;
const MORE_COMPONENTS: u16 = 0x0020;
const X_AND_Y_SCALE: u16 = 0x0040;
const TWO_BY_TWO: u16 = 0x0080;
const SCALED_COMPONENT_OFFSET: u16 = 0x0800;
const UNSCALED_COMPONENT_OFFSET: u16 = 0x1000;

const ON_CURVE: u8 = 0x01;
const X_SHORT: u8 = 0x02;
const Y_SHORT: u8 = 0x04;
const REPEAT: u8 = 0x08;
const X_SAME_OR_POSITIVE: u8 = 0x10;
const Y_SAME_OR_POSITIVE: u8 = 0x20;

const CMAP_PREFERENCE: [(u16, u16); 4] = [(3, 10), (0, 4), (3, 1), (0, 3)];

/// Closed vocabulary of structured font parse and layout failure reasons matching
/// `FontErrorReason` in `packages/modeling/src/font.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FontErrorReason {
    NotSfnt,
    Collection,
    CffOutlines,
    VariableFont,
    PointMatchingComposite,
    MissingVerticalMetrics,
    Truncated,
    MissingTable,
    MalformedTable,
    NoUnicodeCmap,
    GlyphOutOfRange,
    RecursionLimit,
    SegmentBudget,
}

impl FontErrorReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotSfnt => "not-sfnt",
            Self::Collection => "collection",
            Self::CffOutlines => "cff-outlines",
            Self::VariableFont => "variable-font",
            Self::PointMatchingComposite => "point-matching-composite",
            Self::MissingVerticalMetrics => "missing-vertical-metrics",
            Self::Truncated => "truncated",
            Self::MissingTable => "missing-table",
            Self::MalformedTable => "malformed-table",
            Self::NoUnicodeCmap => "no-unicode-cmap",
            Self::GlyphOutOfRange => "glyph-out-of-range",
            Self::RecursionLimit => "recursion-limit",
            Self::SegmentBudget => "segment-budget",
        }
    }

    pub fn modeling_code(self) -> &'static str {
        match self {
            Self::SegmentBudget => "model-work-budget",
            Self::Collection
            | Self::CffOutlines
            | Self::VariableFont
            | Self::PointMatchingComposite
            | Self::MissingVerticalMetrics => "model-capability-unavailable",
            Self::NotSfnt
            | Self::Truncated
            | Self::MissingTable
            | Self::MalformedTable
            | Self::NoUnicodeCmap
            | Self::GlyphOutOfRange
            | Self::RecursionLimit => "model-invalid-argument",
        }
    }

    pub fn expected(self) -> &'static str {
        match self {
            Self::NotSfnt => "a TrueType sfnt file (version 1.0 or true)",
            Self::Collection => "a single-face font, not a TrueType collection",
            Self::CffOutlines => "TrueType outlines (glyf), not CFF",
            Self::VariableFont => "a static font; variable fonts must be instanced first",
            Self::PointMatchingComposite => "composite glyphs with XY offsets",
            Self::MissingVerticalMetrics => "a font with vhea and vmtx tables for vertical layout",
            Self::Truncated => "table ranges inside the file",
            Self::MissingTable => "head, maxp, hhea, hmtx, loca, glyf and cmap tables",
            Self::MalformedTable => "well-formed table fields",
            Self::NoUnicodeCmap => "a format 4 or format 12 Unicode cmap subtable",
            Self::GlyphOutOfRange => "a glyph index in [0, glyphCount)",
            Self::RecursionLimit => "composite nesting no deeper than 8 levels",
            Self::SegmentBudget => "flattened curves within the segment budget",
        }
    }

    pub fn hint(self) -> Option<&'static str> {
        match self {
            Self::Collection => Some("extract one face into a single-font .ttf file first"),
            Self::CffOutlines => {
                Some("supply a TrueType (glyf) font; CFF/OpenType outlines are not read")
            }
            Self::VariableFont => Some(
                "instance the font at the wanted weight first (fontTools instancer); gvar deltas are not applied",
            ),
            Self::PointMatchingComposite => Some("re-save the font with XY-offset composites"),
            Self::MissingVerticalMetrics => {
                Some("use direction horizontal, or supply a font with vmtx")
            }
            Self::SegmentBudget => Some("raise the tolerance or shorten the text"),
            _ => None,
        }
    }
}

/// Structured error returned by TrueType parsing, glyph queries, and `font_region`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FontError {
    pub code: &'static str,
    pub reason: Option<FontErrorReason>,
    pub message: String,
    pub detail_json: String,
    pub hint: Option<String>,
}

impl FontError {
    pub fn from_reason(reason: FontErrorReason, extra_json_fields: &str) -> Self {
        let mut detail = String::with_capacity(24 + extra_json_fields.len());
        detail.push_str("{\"reason\":");
        detail.push_str(&json_escape(reason.as_str()));
        if !extra_json_fields.is_empty() {
            detail.push(',');
            detail.push_str(extra_json_fields);
        }
        detail.push('}');
        Self {
            code: reason.modeling_code(),
            reason: Some(reason),
            message: reason.expected().to_string(),
            detail_json: detail,
            hint: reason.hint().map(str::to_string),
        }
    }

    pub fn invalid_argument(message: impl Into<String>) -> Self {
        Self {
            code: "model-invalid-argument",
            reason: None,
            message: message.into(),
            detail_json: "{}".to_string(),
            hint: None,
        }
    }

    pub fn from_bevel_error(err: BevelError) -> Self {
        Self {
            code: err.code,
            reason: None,
            message: err.message,
            detail_json: err.detail_json,
            hint: err.hint,
        }
    }

    /// Serialize to UTF-8 JSON matching both `RustFullOpError` and `{ reason, message, detail }`.
    pub fn to_json(&self) -> String {
        let reason_json = match self.reason {
            Some(r) => json_escape(r.as_str()),
            None => "null".to_string(),
        };
        let hint_json = match &self.hint {
            Some(h) => json_escape(h),
            None => "null".to_string(),
        };
        format!(
            "{{\"code\":{},\"reason\":{},\"message\":{},\"detail\":{},\"hint\":{}}}",
            json_escape(self.code),
            reason_json,
            json_escape(&self.message),
            self.detail_json,
            hint_json,
        )
    }
}

/// Escape any UTF-8 string as a valid JSON string literal.
pub fn json_escape(s: &str) -> String {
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
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn tag_to_latin1_string(tag: [u8; 4]) -> String {
    let mut s = String::with_capacity(4);
    for b in tag {
        s.push(char::from(b));
    }
    s
}

/// Metadata extracted from a parsed TrueType face.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FontMetadata {
    pub units_per_em: u16,
    pub glyph_count: u16,
    pub variable: bool,
    pub has_vertical_metrics: bool,
    pub ascender: i16,
    pub descender: i16,
    pub line_gap: i16,
}

/// Per-glyph metrics in font units matching `GlyphInfo` in `font.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GlyphInfo {
    /// Horizontal advance in font units.
    pub advance: u16,
    /// Vertical advance in font units (0 when the font has no vmtx).
    pub vertical_advance: u16,
    /// Vertical origin (`yMax + topSideBearing`) in font units, 0 without vmtx or contours.
    pub vertical_origin: i32,
    /// Glyph bounding box `[xMin, yMin, xMax, yMax]` in font units, absent for empty glyphs.
    pub bounds: Option<[i16; 4]>,
}

/// Layout text direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TextDirection {
    #[default]
    Horizontal,
    Vertical,
}

/// Per-line or per-column alignment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TextAlign {
    #[default]
    Start,
    Center,
}

/// Options for `font_region`, matching `FontRegionOptions` in `font.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct FontRegionOptions {
    /// Em size in region units (default 1.0).
    pub size: Option<f64>,
    /// Horizontal (default) or vertical (columns right to left, top to bottom).
    pub direction: TextDirection,
    /// Extra space between glyphs as a fraction of size (default 0.0).
    pub tracking: Option<f64>,
    /// Line or column pitch as a fraction of size (default 1.2).
    pub line_spacing: Option<f64>,
    /// Start (default) or center alignment per line or column.
    pub align: TextAlign,
    /// Maximum chord error of flattened curves in region units (default `size * 1e-3`).
    pub tolerance: Option<f64>,
}

/// Result of `font_region`, matching `FontRegionResult` in `font.ts`.
#[derive(Debug, Clone, PartialEq)]
pub struct FontRegionResult {
    pub region: Region2,
    /// Distinct characters with no glyph in the font; they are skipped, not drawn.
    pub missing: Vec<String>,
}

// ---- Bounds-checked SFNT table reader -----------------------------------------

#[derive(Debug, Clone, Copy)]
struct Table<'a> {
    data: &'a [u8],
    tag: &'a str,
    offset: usize,
    length: usize,
}

#[inline]
fn in_range(total: usize, offset: usize, size: usize) -> bool {
    offset.checked_add(size).is_some_and(|end| end <= total)
}

impl<'a> Table<'a> {
    fn new(data: &'a [u8], tag: &'a str, offset: usize, length: usize) -> Self {
        Self {
            data,
            tag,
            offset,
            length,
        }
    }

    fn at(&self, rel: usize, size: usize) -> Result<usize, FontError> {
        if !in_range(self.length, rel, size) {
            return Err(FontError::from_reason(
                FontErrorReason::MalformedTable,
                &format!(
                    "\"table\":{},\"offset\":{},\"size\":{}",
                    json_escape(self.tag),
                    rel,
                    size
                ),
            ));
        }
        Ok(self.offset + rel)
    }

    fn u8(&self, rel: usize) -> Result<u8, FontError> {
        let idx = self.at(rel, 1)?;
        Ok(self.data[idx])
    }

    fn i8(&self, rel: usize) -> Result<i8, FontError> {
        Ok(self.u8(rel)? as i8)
    }

    fn u16(&self, rel: usize) -> Result<u16, FontError> {
        let idx = self.at(rel, 2)?;
        Ok(u16::from_be_bytes([self.data[idx], self.data[idx + 1]]))
    }

    fn i16(&self, rel: usize) -> Result<i16, FontError> {
        let idx = self.at(rel, 2)?;
        Ok(i16::from_be_bytes([self.data[idx], self.data[idx + 1]]))
    }

    fn u32(&self, rel: usize) -> Result<u32, FontError> {
        let idx = self.at(rel, 4)?;
        Ok(u32::from_be_bytes([
            self.data[idx],
            self.data[idx + 1],
            self.data[idx + 2],
            self.data[idx + 3],
        ]))
    }

    fn f2dot14(&self, rel: usize) -> Result<f64, FontError> {
        Ok(f64::from(self.i16(rel)?) / 16384.0)
    }

    fn sub(&self, rel: usize, length: usize) -> Result<Table<'a>, FontError> {
        let abs = self.at(rel, length)?;
        Ok(Table::new(self.data, self.tag, abs, length))
    }
}

#[derive(Debug, Clone, Copy)]
struct TableSpan {
    offset: usize,
    length: usize,
}

fn read_directory(bytes: &[u8]) -> Result<BTreeMap<[u8; 4], TableSpan>, FontError> {
    let whole = Table::new(bytes, "file", 0, bytes.len());
    let count = usize::from(whole.u16(4)?);
    let dir_bytes = count.checked_mul(16).ok_or_else(|| {
        FontError::from_reason(
            FontErrorReason::MalformedTable,
            "\"table\":\"file\",\"offset\":12",
        )
    })?;
    whole.at(12, dir_bytes)?;
    let mut tables = BTreeMap::new();
    for i in 0..count {
        let base = 12 + i * 16;
        let tag = [
            whole.u8(base)?,
            whole.u8(base + 1)?,
            whole.u8(base + 2)?,
            whole.u8(base + 3)?,
        ];
        let offset = whole.u32(base + 8)? as usize;
        let length = whole.u32(base + 12)? as usize;
        if !in_range(bytes.len(), offset, length) {
            let tag_str = tag_to_latin1_string(tag);
            return Err(FontError::from_reason(
                FontErrorReason::Truncated,
                &format!(
                    "\"table\":{},\"offset\":{},\"length\":{}",
                    json_escape(&tag_str),
                    offset,
                    length
                ),
            ));
        }
        tables.entry(tag).or_insert(TableSpan { offset, length });
    }
    Ok(tables)
}

fn require_table<'a>(
    bytes: &'a [u8],
    dir: &BTreeMap<[u8; 4], TableSpan>,
    tag: [u8; 4],
    tag_name: &'static str,
) -> Result<Table<'a>, FontError> {
    let span = dir.get(&tag).ok_or_else(|| {
        FontError::from_reason(
            FontErrorReason::MissingTable,
            &format!("\"table\":{}", json_escape(tag_name)),
        )
    })?;
    Ok(Table::new(bytes, tag_name, span.offset, span.length))
}

fn optional_table<'a>(
    bytes: &'a [u8],
    dir: &BTreeMap<[u8; 4], TableSpan>,
    tag: [u8; 4],
    tag_name: &'static str,
) -> Option<Table<'a>> {
    dir.get(&tag)
        .map(|span| Table::new(bytes, tag_name, span.offset, span.length))
}

// ---- Unicode cmap lookup (Format 4 and Format 12) -----------------------------

#[derive(Debug, Clone, Copy)]
enum CmapSubtable<'a> {
    Format4 {
        sub: Table<'a>,
        segments: usize,
        end_codes: usize,
        start_codes: usize,
        deltas: usize,
        range_offsets: usize,
    },
    Format12 {
        sub: Table<'a>,
        groups: usize,
    },
}

impl<'a> CmapSubtable<'a> {
    fn parse(cmap: Table<'a>) -> Result<Self, FontError> {
        let count = usize::from(cmap.u16(2)?);
        let mut chosen: Option<Table<'a>> = None;
        'outer: for (platform, encoding) in CMAP_PREFERENCE {
            for i in 0..count {
                let base = 4 + i * 8;
                if cmap.u16(base)? != platform || cmap.u16(base + 2)? != encoding {
                    continue;
                }
                let offset = cmap.u32(base + 4)? as usize;
                let sub_len = cmap.length.checked_sub(offset).ok_or_else(|| {
                    FontError::from_reason(
                        FontErrorReason::MalformedTable,
                        &format!("\"table\":\"cmap\",\"offset\":{},\"size\":0", offset),
                    )
                })?;
                let sub = cmap.sub(offset, sub_len)?;
                let format = sub.u16(0)?;
                if format == 4 || format == 12 {
                    chosen = Some(sub);
                    break 'outer;
                }
            }
        }
        let sub = chosen.ok_or_else(|| FontError::from_reason(FontErrorReason::NoUnicodeCmap, ""))?;
        if sub.u16(0)? == 4 {
            let seg_x2 = usize::from(sub.u16(6)?);
            let segments = seg_x2 >> 1;
            if segments == 0 {
                return Err(FontError::from_reason(
                    FontErrorReason::NoUnicodeCmap,
                    "\"format\":4",
                ));
            }
            let end_codes = 14usize;
            let start_codes = end_codes + seg_x2 + 2;
            let deltas = start_codes + seg_x2;
            let range_offsets = deltas + seg_x2;
            sub.at(range_offsets, seg_x2)?;
            Ok(Self::Format4 {
                sub,
                segments,
                end_codes,
                start_codes,
                deltas,
                range_offsets,
            })
        } else {
            let groups = sub.u32(12)? as usize;
            let byte_len = groups.checked_mul(12).ok_or_else(|| {
                FontError::from_reason(
                    FontErrorReason::MalformedTable,
                    "\"table\":\"cmap\",\"offset\":16",
                )
            })?;
            sub.at(16, byte_len)?;
            Ok(Self::Format12 { sub, groups })
        }
    }

    fn lookup(&self, code_point: u32) -> Result<u32, FontError> {
        match *self {
            Self::Format4 {
                sub,
                segments,
                end_codes,
                start_codes,
                deltas,
                range_offsets,
            } => {
                if code_point > 0xffff {
                    return Ok(0);
                }
                let cp = code_point as u16;
                let mut lo = 0usize;
                let mut hi = segments;
                while lo < hi {
                    let mid = lo + ((hi - lo) >> 1);
                    if sub.u16(end_codes + mid * 2)? < cp {
                        lo = mid + 1;
                    } else {
                        hi = mid;
                    }
                }
                if lo >= segments {
                    return Ok(0);
                }
                let start = sub.u16(start_codes + lo * 2)?;
                if cp < start {
                    return Ok(0);
                }
                let delta = sub.u16(deltas + lo * 2)?;
                let range_offset = sub.u16(range_offsets + lo * 2)?;
                if range_offset == 0 {
                    return Ok(u32::from(cp.wrapping_add(delta)));
                }
                let glyph_pos = range_offsets
                    .checked_add(lo * 2)
                    .and_then(|v| v.checked_add(usize::from(range_offset)))
                    .and_then(|v| v.checked_add(usize::from(cp - start) * 2))
                    .ok_or_else(|| {
                        FontError::from_reason(
                            FontErrorReason::MalformedTable,
                            "\"table\":\"cmap\"",
                        )
                    })?;
                let glyph = sub.u16(glyph_pos)?;
                if glyph == 0 {
                    Ok(0)
                } else {
                    Ok(u32::from(glyph.wrapping_add(delta)))
                }
            }
            Self::Format12 { sub, groups } => {
                let mut lo = 0usize;
                let mut hi = groups;
                while lo < hi {
                    let mid = lo + ((hi - lo) >> 1);
                    if sub.u32(16 + mid * 12 + 4)? < code_point {
                        lo = mid + 1;
                    } else {
                        hi = mid;
                    }
                }
                if lo >= groups {
                    return Ok(0);
                }
                let base = 16 + lo * 12;
                let start = sub.u32(base)?;
                if code_point < start {
                    return Ok(0);
                }
                let start_glyph = sub.u32(base + 8)?;
                Ok(start_glyph.wrapping_add(code_point - start))
            }
        }
    }
}

// ---- Raw contour & quadratic Bezier flattening --------------------------------

#[derive(Debug, Clone)]
struct RawContour {
    x: Vec<f64>,
    y: Vec<f64>,
    on: Vec<bool>,
}

struct SegmentBudget {
    segments: usize,
}

impl SegmentBudget {
    fn new() -> Self {
        Self { segments: 0 }
    }

    fn spend(&mut self, segments: usize) -> Result<(), FontError> {
        let next = self.segments.saturating_add(segments);
        self.segments = next;
        if self.segments > SEGMENT_BUDGET {
            return Err(FontError::from_reason(
                FontErrorReason::SegmentBudget,
                &format!("\"limit\":{}", SEGMENT_BUDGET),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy)]
struct SeqPoint {
    x: f64,
    y: f64,
    on: bool,
}

fn flatten_contour(
    contour: &RawContour,
    tolerance: f64,
    budget: &mut SegmentBudget,
) -> Result<Vec<Point2>, FontError> {
    let count = contour.on.len();
    if count == 0 {
        return Ok(Vec::new());
    }
    let mut seq = Vec::with_capacity(count + 2);
    if let Some(first_on) = contour.on.iter().position(|&b| b) {
        for k in 0..=count {
            let i = (first_on + k) % count;
            seq.push(SeqPoint {
                x: contour.x[i],
                y: contour.y[i],
                on: contour.on[i],
            });
        }
    } else {
        let p0x = contour.x[0];
        let p0y = contour.y[0];
        let p1x = contour.x[1 % count];
        let p1y = contour.y[1 % count];
        let start = SeqPoint {
            x: (p0x + p1x) / 2.0,
            y: (p0y + p1y) / 2.0,
            on: true,
        };
        seq.push(start);
        for i in 1..=count {
            let j = i % count;
            seq.push(SeqPoint {
                x: contour.x[j],
                y: contour.y[j],
                on: false,
            });
        }
        seq.push(start);
    }

    let mut out: Vec<Point2> = Vec::new();
    let first = seq[0];
    let mut cx = first.x;
    let mut cy = first.y;
    out.push([cx, cy]);
    let mut has_control = false;
    let mut kx = 0.0;
    let mut ky = 0.0;

    let emit_quad = |cx: &mut f64,
                     cy: &mut f64,
                     x1: f64,
                     y1: f64,
                     x2: f64,
                     y2: f64,
                     out: &mut Vec<Point2>,
                     budget: &mut SegmentBudget|
     -> Result<(), FontError> {
        let dx = *cx - 2.0 * x1 + x2;
        let dy = *cy - 2.0 * y1 + y2;
        let d = (dx * dx + dy * dy).sqrt();
        let steps_f = (d / (4.0 * tolerance)).sqrt().ceil();
        if !steps_f.is_finite() || steps_f > SEGMENT_BUDGET as f64 {
            return Err(FontError::from_reason(
                FontErrorReason::SegmentBudget,
                &format!("\"limit\":{}", SEGMENT_BUDGET),
            ));
        }
        let n = (steps_f as usize).max(1);
        budget.spend(n)?;
        let n_f = n as f64;
        for k in 1..=n {
            let t = (k as f64) / n_f;
            let u = 1.0 - t;
            out.push([
                u * u * *cx + 2.0 * u * t * x1 + t * t * x2,
                u * u * *cy + 2.0 * u * t * y1 + t * t * y2,
            ]);
        }
        *cx = x2;
        *cy = y2;
        Ok(())
    };

    for point in &seq[1..] {
        if point.on {
            if has_control {
                emit_quad(&mut cx, &mut cy, kx, ky, point.x, point.y, &mut out, budget)?;
            } else {
                budget.spend(1)?;
                out.push([point.x, point.y]);
                cx = point.x;
                cy = point.y;
            }
            has_control = false;
        } else {
            if has_control {
                emit_quad(
                    &mut cx,
                    &mut cy,
                    kx,
                    ky,
                    (kx + point.x) / 2.0,
                    (ky + point.y) / 2.0,
                    &mut out,
                    budget,
                )?;
            }
            kx = point.x;
            ky = point.y;
            has_control = true;
        }
    }

    let mut ring: Vec<Point2> = Vec::with_capacity(out.len());
    for p in out {
        if ring.last().is_none_or(|last| last[0] != p[0] || last[1] != p[1]) {
            ring.push(p);
        }
    }
    if ring.len() > 1 {
        let head = ring[0];
        let tail = ring[ring.len() - 1];
        if head[0] == tail[0] && head[1] == tail[1] {
            ring.pop();
        }
    }
    if ring.len() >= 3 {
        Ok(ring)
    } else {
        Ok(Vec::new())
    }
}

// ---- Parsed TrueType face -----------------------------------------------------

/// Parsed zero-copy view over one static TrueType (`glyf`) SFNT face.
#[derive(Debug, Clone)]
pub struct TrueTypeFont<'a> {
    pub units_per_em: u16,
    pub glyph_count: u16,
    pub variable: bool,
    pub has_vertical_metrics: bool,
    pub ascender: i16,
    pub descender: i16,
    pub line_gap: i16,
    loc_long: bool,
    h_metric_count: usize,
    v_metric_count: usize,
    hmtx: Table<'a>,
    vmtx: Option<Table<'a>>,
    loca: Table<'a>,
    glyf: Table<'a>,
    cmap: CmapSubtable<'a>,
}

impl<'a> TrueTypeFont<'a> {
    /// Parse and validate one SFNT TrueType face. Every table range is bounds-checked.
    pub fn parse(bytes: &'a [u8]) -> Result<Self, FontError> {
        let whole = Table::new(bytes, "file", 0, bytes.len());
        let sfnt = whole.u32(0)?;
        if sfnt == TAG_TTCF {
            return Err(FontError::from_reason(FontErrorReason::Collection, ""));
        }
        if sfnt == TAG_OTTO {
            return Err(FontError::from_reason(
                FontErrorReason::CffOutlines,
                "\"sfnt\":\"OTTO\"",
            ));
        }
        if sfnt != TRUETYPE_VERSION && sfnt != TAG_TRUE {
            return Err(FontError::from_reason(
                FontErrorReason::NotSfnt,
                &format!("\"sfnt\":{}", sfnt),
            ));
        }

        let dir = read_directory(bytes)?;

        let head = require_table(bytes, &dir, *b"head", "head")?;
        if head.u32(12)? != HEAD_MAGIC {
            return Err(FontError::from_reason(
                FontErrorReason::MalformedTable,
                "\"table\":\"head\"",
            ));
        }
        let units_per_em = head.u16(18)?;
        if !(16..=16384).contains(&units_per_em) {
            return Err(FontError::from_reason(
                FontErrorReason::MalformedTable,
                &format!("\"table\":\"head\",\"unitsPerEm\":{}", units_per_em),
            ));
        }
        let loc_format = head.i16(50)?;
        if loc_format != 0 && loc_format != 1 {
            return Err(FontError::from_reason(
                FontErrorReason::MalformedTable,
                &format!("\"table\":\"head\",\"indexToLocFormat\":{}", loc_format),
            ));
        }
        let loc_long = loc_format == 1;

        let maxp = require_table(bytes, &dir, *b"maxp", "maxp")?;
        let glyph_count = maxp.u16(4)?;
        if glyph_count < 1 {
            return Err(FontError::from_reason(
                FontErrorReason::MalformedTable,
                "\"table\":\"maxp\"",
            ));
        }

        let hhea = require_table(bytes, &dir, *b"hhea", "hhea")?;
        let ascender = hhea.i16(4)?;
        let descender = hhea.i16(6)?;
        let line_gap = hhea.i16(8)?;
        let h_metric_count = usize::from(hhea.u16(34)?);
        if h_metric_count < 1 || h_metric_count > usize::from(glyph_count) {
            return Err(FontError::from_reason(
                FontErrorReason::MalformedTable,
                &format!("\"table\":\"hhea\",\"hMetricCount\":{}", h_metric_count),
            ));
        }
        let hmtx = require_table(bytes, &dir, *b"hmtx", "hmtx")?;
        hmtx.at(0, h_metric_count * 4)?;

        let vhea = optional_table(bytes, &dir, *b"vhea", "vhea");
        let vmtx = optional_table(bytes, &dir, *b"vmtx", "vmtx");
        let mut v_metric_count = 0usize;
        if let (Some(vhea_tbl), Some(vmtx_tbl)) = (vhea, vmtx) {
            v_metric_count = usize::from(vhea_tbl.u16(34)?);
            if v_metric_count < 1 || v_metric_count > usize::from(glyph_count) {
                return Err(FontError::from_reason(
                    FontErrorReason::MalformedTable,
                    &format!(
                        "\"table\":\"vhea\",\"verticalMetricCount\":{}",
                        v_metric_count
                    ),
                ));
            }
            vmtx_tbl.at(0, v_metric_count * 4)?;
        }
        let has_vertical_metrics = vmtx.is_some() && v_metric_count > 0;

        let loca = require_table(bytes, &dir, *b"loca", "loca")?;
        let glyf = match optional_table(bytes, &dir, *b"glyf", "glyf") {
            Some(t) => t,
            None => {
                if dir.contains_key(b"CFF ") || dir.contains_key(b"CFF2") {
                    return Err(FontError::from_reason(FontErrorReason::CffOutlines, ""));
                }
                return Err(FontError::from_reason(
                    FontErrorReason::MissingTable,
                    "\"table\":\"glyf\"",
                ));
            }
        };
        let loca_entry_size = if loc_long { 4usize } else { 2usize };
        let loca_bytes = (usize::from(glyph_count) + 1)
            .checked_mul(loca_entry_size)
            .ok_or_else(|| {
                FontError::from_reason(FontErrorReason::MalformedTable, "\"table\":\"loca\"")
            })?;
        loca.at(0, loca_bytes)?;

        let cmap_table = require_table(bytes, &dir, *b"cmap", "cmap")?;
        let cmap = CmapSubtable::parse(cmap_table)?;
        let variable = dir.contains_key(b"fvar");

        Ok(Self {
            units_per_em,
            glyph_count,
            variable,
            has_vertical_metrics,
            ascender,
            descender,
            line_gap,
            loc_long,
            h_metric_count,
            v_metric_count,
            hmtx,
            vmtx,
            loca,
            glyf,
            cmap,
        })
    }

    pub fn metadata(&self) -> FontMetadata {
        FontMetadata {
            units_per_em: self.units_per_em,
            glyph_count: self.glyph_count,
            variable: self.variable,
            has_vertical_metrics: self.has_vertical_metrics,
            ascender: self.ascender,
            descender: self.descender,
            line_gap: self.line_gap,
        }
    }

    /// Map a Unicode code point through `cmap`; unmapped or out-of-range glyphs return `0`.
    pub fn glyph_id(&self, code_point: u32) -> Result<u32, FontError> {
        let gid = self.cmap.lookup(code_point)?;
        Ok(if gid < u32::from(self.glyph_count) {
            gid
        } else {
            0
        })
    }

    fn horizontal_advance(&self, gid: usize) -> Result<u16, FontError> {
        let idx = gid.min(self.h_metric_count - 1);
        self.hmtx.u16(idx * 4)
    }

    fn vertical_advance(&self, gid: usize) -> Result<u16, FontError> {
        if !self.has_vertical_metrics {
            return Ok(0);
        }
        if let Some(vmtx) = self.vmtx {
            let idx = gid.min(self.v_metric_count - 1);
            vmtx.u16(idx * 4)
        } else {
            Ok(0)
        }
    }

    fn top_side_bearing(&self, gid: usize) -> Result<i16, FontError> {
        if !self.has_vertical_metrics {
            return Ok(0);
        }
        let Some(vmtx) = self.vmtx else {
            return Ok(0);
        };
        if gid < self.v_metric_count {
            vmtx.i16(gid * 4 + 2)
        } else {
            let rel = self.v_metric_count * 4 + (gid - self.v_metric_count) * 2;
            vmtx.i16(rel)
        }
    }

    fn glyph_offset(&self, gid: usize) -> Result<usize, FontError> {
        if self.loc_long {
            Ok(self.loca.u32(gid * 4)? as usize)
        } else {
            Ok(usize::from(self.loca.u16(gid * 2)?) * 2)
        }
    }

    fn glyph_range(&self, glyph_id: i32) -> Result<(usize, usize), FontError> {
        if glyph_id < 0 || glyph_id >= i32::from(self.glyph_count) {
            return Err(FontError::from_reason(
                FontErrorReason::GlyphOutOfRange,
                &format!(
                    "\"glyphId\":{},\"glyphCount\":{}",
                    glyph_id, self.glyph_count
                ),
            ));
        }
        let gid = glyph_id as usize;
        let start = self.glyph_offset(gid)?;
        let end = self.glyph_offset(gid + 1)?;
        if end < start || end > self.glyf.length {
            return Err(FontError::from_reason(
                FontErrorReason::MalformedTable,
                &format!("\"table\":\"loca\",\"glyphId\":{}", glyph_id),
            ));
        }
        Ok((start, end))
    }

    fn glyph_box(&self, glyph_start: usize) -> Result<Option<[i16; 4]>, FontError> {
        if glyph_start >= self.glyf.length {
            return Ok(None);
        }
        let contours = self.glyf.i16(glyph_start)?;
        if contours == 0 {
            return Ok(None);
        }
        Ok(Some([
            self.glyf.i16(glyph_start + 2)?,
            self.glyf.i16(glyph_start + 4)?,
            self.glyf.i16(glyph_start + 6)?,
            self.glyf.i16(glyph_start + 8)?,
        ]))
    }

    /// Return metrics and optional bounding box for `glyph_id`.
    pub fn glyph_info(&self, glyph_id: i32) -> Result<GlyphInfo, FontError> {
        let (start, end) = self.glyph_range(glyph_id)?;
        let gid = glyph_id as usize;
        let bounds = if end > start {
            self.glyph_box(start)?
        } else {
            None
        };
        let vertical_origin = match bounds {
            None => 0,
            Some(b) => i32::from(b[3]) + i32::from(self.top_side_bearing(gid)?),
        };
        Ok(GlyphInfo {
            advance: self.horizontal_advance(gid)?,
            vertical_advance: self.vertical_advance(gid)?,
            vertical_origin,
            bounds,
        })
    }

    fn read_contours(&self, glyph_id: i32, depth: usize) -> Result<Vec<RawContour>, FontError> {
        if depth > MAX_COMPOSITE_DEPTH {
            return Err(FontError::from_reason(
                FontErrorReason::RecursionLimit,
                &format!("\"glyphId\":{}", glyph_id),
            ));
        }
        let (start, end) = self.glyph_range(glyph_id)?;
        if start == end {
            return Ok(Vec::new());
        }
        let contour_count = self.glyf.i16(start)?;
        if contour_count >= 0 {
            self.simple_glyph(start, contour_count as usize, end)
        } else {
            self.composite_glyph(start, depth)
        }
    }

    fn simple_glyph(
        &self,
        start: usize,
        contour_count: usize,
        end: usize,
    ) -> Result<Vec<RawContour>, FontError> {
        if contour_count == 0 {
            return Ok(Vec::new());
        }
        let mut end_points = Vec::with_capacity(contour_count);
        let mut cursor = start + 10;
        for _ in 0..contour_count {
            let end_point = usize::from(self.glyf.u16(cursor)?);
            if let Some(&prev) = end_points.last() {
                if end_point <= prev {
                    return Err(FontError::from_reason(
                        FontErrorReason::MalformedTable,
                        "\"table\":\"glyf\",\"reason\":\"endpoints\"",
                    ));
                }
            }
            end_points.push(end_point);
            cursor += 2;
        }
        let point_count = end_points[contour_count - 1] + 1;
        let instruction_length = usize::from(self.glyf.u16(cursor)?);
        cursor = cursor
            .checked_add(2)
            .and_then(|c| c.checked_add(instruction_length))
            .ok_or_else(|| {
                FontError::from_reason(
                    FontErrorReason::MalformedTable,
                    "\"table\":\"glyf\",\"reason\":\"overrun\"",
                )
            })?;

        let mut flags = vec![0u8; point_count];
        let mut i = 0usize;
        while i < point_count {
            let flag = self.glyf.u8(cursor)?;
            cursor += 1;
            flags[i] = flag;
            i += 1;
            if (flag & REPEAT) != 0 {
                let repeat = usize::from(self.glyf.u8(cursor)?);
                cursor += 1;
                for _ in 0..repeat {
                    if i >= point_count {
                        break;
                    }
                    flags[i] = flag;
                    i += 1;
                }
            }
        }

        let mut xs = vec![0.0f64; point_count];
        let mut ys = vec![0.0f64; point_count];
        let mut x = 0i64;
        for idx in 0..point_count {
            let flag = flags[idx];
            if (flag & X_SHORT) != 0 {
                let d = i64::from(self.glyf.u8(cursor)?);
                cursor += 1;
                x += if (flag & X_SAME_OR_POSITIVE) != 0 {
                    d
                } else {
                    -d
                };
            } else if (flag & X_SAME_OR_POSITIVE) == 0 {
                x += i64::from(self.glyf.i16(cursor)?);
                cursor += 2;
            }
            xs[idx] = x as f64;
        }
        let mut y = 0i64;
        for idx in 0..point_count {
            let flag = flags[idx];
            if (flag & Y_SHORT) != 0 {
                let d = i64::from(self.glyf.u8(cursor)?);
                cursor += 1;
                y += if (flag & Y_SAME_OR_POSITIVE) != 0 {
                    d
                } else {
                    -d
                };
            } else if (flag & Y_SAME_OR_POSITIVE) == 0 {
                y += i64::from(self.glyf.i16(cursor)?);
                cursor += 2;
            }
            ys[idx] = y as f64;
        }

        if cursor > end {
            return Err(FontError::from_reason(
                FontErrorReason::MalformedTable,
                "\"table\":\"glyf\",\"reason\":\"overrun\"",
            ));
        }

        let mut contours = Vec::with_capacity(contour_count);
        let mut first = 0usize;
        for last in end_points {
            let len = last - first + 1;
            let mut cx = Vec::with_capacity(len);
            let mut cy = Vec::with_capacity(len);
            let mut con = Vec::with_capacity(len);
            for k in first..=last {
                cx.push(xs[k]);
                cy.push(ys[k]);
                con.push((flags[k] & ON_CURVE) != 0);
            }
            contours.push(RawContour {
                x: cx,
                y: cy,
                on: con,
            });
            first = last + 1;
        }
        Ok(contours)
    }

    fn composite_glyph(&self, start: usize, depth: usize) -> Result<Vec<RawContour>, FontError> {
        let mut contours = Vec::new();
        let mut cursor = start + 10;
        let mut more = true;
        while more {
            let flags = self.glyf.u16(cursor)?;
            let component = i32::from(self.glyf.u16(cursor + 2)?);
            cursor += 4;
            if (flags & ARGS_ARE_XY) == 0 {
                return Err(FontError::from_reason(
                    FontErrorReason::PointMatchingComposite,
                    "",
                ));
            }
            let (mut dx, mut dy) = if (flags & ARGS_ARE_WORDS) != 0 {
                let dx = f64::from(self.glyf.i16(cursor)?);
                let dy = f64::from(self.glyf.i16(cursor + 2)?);
                cursor += 4;
                (dx, dy)
            } else {
                let dx = f64::from(self.glyf.i8(cursor)?);
                let dy = f64::from(self.glyf.i8(cursor + 1)?);
                cursor += 2;
                (dx, dy)
            };
            let mut a = 1.0;
            let mut b = 0.0;
            let mut c = 0.0;
            let mut d = 1.0;
            if (flags & WE_HAVE_A_SCALE) != 0 {
                a = self.glyf.f2dot14(cursor)?;
                d = a;
                cursor += 2;
            } else if (flags & X_AND_Y_SCALE) != 0 {
                a = self.glyf.f2dot14(cursor)?;
                d = self.glyf.f2dot14(cursor + 2)?;
                cursor += 4;
            } else if (flags & TWO_BY_TWO) != 0 {
                a = self.glyf.f2dot14(cursor)?;
                b = self.glyf.f2dot14(cursor + 2)?;
                c = self.glyf.f2dot14(cursor + 4)?;
                d = self.glyf.f2dot14(cursor + 6)?;
                cursor += 8;
            }
            if (flags & SCALED_COMPONENT_OFFSET) != 0 && (flags & UNSCALED_COMPONENT_OFFSET) == 0 {
                let sx = a * dx + c * dy;
                let sy = b * dx + d * dy;
                dx = sx;
                dy = sy;
            }
            for sub in self.read_contours(component, depth + 1)? {
                let len = sub.x.len();
                let mut tx = Vec::with_capacity(len);
                let mut ty = Vec::with_capacity(len);
                for i in 0..len {
                    let px = sub.x[i];
                    let py = sub.y[i];
                    tx.push(a * px + c * py + dx);
                    ty.push(b * px + d * py + dy);
                }
                contours.push(RawContour {
                    x: tx,
                    y: ty,
                    on: sub.on,
                });
            }
            more = (flags & MORE_COMPONENTS) != 0;
        }
        Ok(contours)
    }

    /// Flattened closed rings in font units for `glyph_id` within `tolerance` font units.
    pub fn glyph_rings(&self, glyph_id: i32, tolerance: f64) -> Result<Vec<Vec<Point2>>, FontError> {
        self.glyph_range(glyph_id)?;
        let mut budget = SegmentBudget::new();
        let contours = self.read_contours(glyph_id, 0)?;
        let mut rings = Vec::with_capacity(contours.len());
        for contour in &contours {
            let ring = flatten_contour(contour, tolerance, &mut budget)?;
            if !ring.is_empty() {
                rings.push(ring);
            }
        }
        Ok(rings)
    }

    /// Lay out `text` into closed 2D region shapes (CCW outers, CW holes) in-process via
    /// `crate::ops::region2d::run_region_shapes`.
    pub fn font_region(
        &self,
        text: &str,
        options: &FontRegionOptions,
    ) -> Result<FontRegionResult, FontError> {
        let size = options.size.unwrap_or(1.0);
        let tracking = options.tracking.unwrap_or(0.0);
        let line_spacing = options.line_spacing.unwrap_or(1.2);
        let tolerance = options.tolerance.unwrap_or(size * 1e-3);
        let vertical = options.direction == TextDirection::Vertical;
        let center = options.align == TextAlign::Center;

        if !size.is_finite() || size <= 0.0 {
            return Err(FontError::invalid_argument(
                "size is a positive finite length",
            ));
        }
        if !tracking.is_finite() || !line_spacing.is_finite() || line_spacing <= 0.0 {
            return Err(FontError::invalid_argument(
                "tracking is finite and lineSpacing is positive",
            ));
        }
        if !tolerance.is_finite() || tolerance <= 0.0 {
            return Err(FontError::invalid_argument(
                "tolerance is a positive finite length",
            ));
        }
        if self.variable {
            return Err(FontError::from_reason(FontErrorReason::VariableFont, ""));
        }
        if vertical && !self.has_vertical_metrics {
            return Err(FontError::from_reason(
                FontErrorReason::MissingVerticalMetrics,
                "",
            ));
        }

        let scale = size / f64::from(self.units_per_em);
        let step = line_spacing * size;
        let gap = tracking * size;

        struct PlacedGlyph {
            tx: f64,
            ty: f64,
            gid: i32,
        }

        let mut missing: Vec<String> = Vec::new();
        let mut lines: Vec<Vec<PlacedGlyph>> = vec![Vec::new()];
        let mut line_extent: Vec<f64> = Vec::new();
        let mut pen = 0.0f64;
        let mut line = 0usize;

        for ch in text.chars() {
            if ch == '\n' {
                let extent = if lines[line].is_empty() {
                    0.0
                } else {
                    (pen - gap).max(0.0)
                };
                line_extent.push(extent);
                line += 1;
                lines.push(Vec::new());
                pen = 0.0;
                continue;
            }
            let gid = self.glyph_id(u32::from(ch))?;
            if gid == 0 {
                let s = ch.to_string();
                if !missing.contains(&s) {
                    missing.push(s);
                }
                continue;
            }
            let gid_i32 = gid as i32;
            let info = self.glyph_info(gid_i32)?;
            if vertical {
                let column = -(line as f64) * step;
                let top = -pen;
                lines[line].push(PlacedGlyph {
                    tx: column - (f64::from(info.advance) * scale) / 2.0,
                    ty: top - f64::from(info.vertical_origin) * scale,
                    gid: gid_i32,
                });
                pen += f64::from(info.vertical_advance) * scale + gap;
            } else {
                lines[line].push(PlacedGlyph {
                    tx: pen,
                    ty: -(line as f64) * step,
                    gid: gid_i32,
                });
                pen += f64::from(info.advance) * scale + gap;
            }
        }
        line_extent.push(if !lines[line].is_empty() {
            (pen - gap).max(0.0)
        } else {
            0.0
        });

        let mut region: Region2 = Vec::new();
        for (l, placed) in lines.iter().enumerate() {
            let shift = if center { -line_extent[l] / 2.0 } else { 0.0 };
            let dx = if vertical { 0.0 } else { shift };
            let dy = if vertical { -shift } else { 0.0 };
            for glyph in placed {
                let rings = self.glyph_rings(glyph.gid, tolerance / scale)?;
                let tx = glyph.tx + dx;
                let ty = glyph.ty + dy;
                let mapped: Vec<Vec<Point2>> = rings
                    .into_iter()
                    .map(|ring| {
                        ring.into_iter()
                            .map(|[x, y]| [tx + x * scale, ty + y * scale])
                            .collect()
                    })
                    .collect();
                let shapes = classify_rings(&mapped)?;
                region.extend(shapes);
            }
        }

        Ok(FontRegionResult { region, missing })
    }
}

/// TrueType fills by nonzero winding: clockwise contours (negative signed area) add
/// material and counter-clockwise contours (positive signed area) remove material.
/// Resolves overlaps in-process via `crate::ops::region2d::run_region_shapes`.
fn classify_rings(rings: &[Vec<Point2>]) -> Result<Region2, FontError> {
    let mut fills: Vec<Shape2> = Vec::new();
    let mut counters: Vec<Shape2> = Vec::new();
    for ring in rings {
        if ring.len() < 3 {
            continue;
        }
        let shape = Shape2::new(ring.clone());
        if signed_area(ring) < 0.0 {
            fills.push(shape);
        } else {
            counters.push(shape);
        }
    }
    if fills.is_empty() {
        return Ok(Vec::new());
    }
    let mut work = WorkBudget::new(DEFAULT_REGION_WORK_BUDGET);
    let filled = run_region_shapes(
        &[fills.as_slice(), fills.as_slice()],
        &RegionJobParams::binary(RegionOp::Union, REGION_WELD_TOLERANCE),
        &mut work,
    )
    .map_err(FontError::from_bevel_error)?;
    if counters.is_empty() {
        return Ok(filled.region);
    }
    let mut diff_work = WorkBudget::new(DEFAULT_REGION_WORK_BUDGET);
    let resolved = run_region_shapes(
        &[filled.region.as_slice(), counters.as_slice()],
        &RegionJobParams::binary(RegionOp::Difference, REGION_WELD_TOLERANCE),
        &mut diff_work,
    )
    .map_err(FontError::from_bevel_error)?;
    Ok(resolved.region)
}

/// Convenience entry matching `parseTrueTypeFont(bytes)`.
pub fn parse_truetype_font(bytes: &[u8]) -> Result<TrueTypeFont<'_>, FontError> {
    TrueTypeFont::parse(bytes)
}

/// Convenience entry matching `fontRegion(font, text, options)`.
pub fn font_region(
    font: &TrueTypeFont<'_>,
    text: &str,
    options: &FontRegionOptions,
) -> Result<FontRegionResult, FontError> {
    font.font_region(text, options)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::region2d::{region_bounds, region_contains};
    use std::path::PathBuf;

    fn pad4(n: usize) -> usize {
        (n + 3) & !3
    }

    fn build_sfnt(tables: &[(&[u8; 4], Vec<u8>)]) -> Vec<u8> {
        let mut sorted: Vec<(&[u8; 4], &[u8])> =
            tables.iter().map(|(t, b)| (*t, b.as_slice())).collect();
        sorted.sort_by_key(|(t, _)| *t);
        let header_size = 12 + sorted.len() * 16;
        let total: usize = header_size + sorted.iter().map(|(_, b)| pad4(b.len())).sum::<usize>();
        let mut out = vec![0u8; total];
        out[0..4].copy_from_slice(&TRUETYPE_VERSION.to_be_bytes());
        out[4..6].copy_from_slice(&(sorted.len() as u16).to_be_bytes());
        let mut offset = header_size;
        for (i, (tag, body)) in sorted.iter().enumerate() {
            let base = 12 + i * 16;
            out[base..base + 4].copy_from_slice(*tag);
            out[base + 8..base + 12].copy_from_slice(&(offset as u32).to_be_bytes());
            out[base + 12..base + 16].copy_from_slice(&(body.len() as u32).to_be_bytes());
            out[offset..offset + body.len()].copy_from_slice(body);
            offset += pad4(body.len());
        }
        out
    }

    fn write_i16(buf: &mut [u8], off: usize, v: i16) {
        buf[off..off + 2].copy_from_slice(&v.to_be_bytes());
    }

    fn write_u16(buf: &mut [u8], off: usize, v: u16) {
        buf[off..off + 2].copy_from_slice(&v.to_be_bytes());
    }

    fn write_u32(buf: &mut [u8], off: usize, v: u32) {
        buf[off..off + 4].copy_from_slice(&v.to_be_bytes());
    }

    struct SynthOptions {
        variable: bool,
        point_match: bool,
        vmtx: bool,
        cw_square: bool,
        format12: bool,
    }

    impl Default for SynthOptions {
        fn default() -> Self {
            Self {
                variable: false,
                point_match: false,
                vmtx: false,
                cw_square: false,
                format12: false,
            }
        }
    }

    /// Mirrors `syntheticFont` in `packages/modeling/src/__tests__/font-outline.unit.test.ts`.
    fn synthetic_font(opts: SynthOptions) -> Vec<u8> {
        let mut square = vec![0u8; 34];
        write_i16(&mut square, 0, 1);
        write_i16(&mut square, 2, 0);
        write_i16(&mut square, 4, 0);
        write_i16(&mut square, 6, 1000);
        write_i16(&mut square, 8, 1000);
        write_u16(&mut square, 10, 3);
        write_u16(&mut square, 12, 0);
        for i in 0..4 {
            square[14 + i] = ON_CURVE;
        }
        let (dx, dy): ([i16; 4], [i16; 4]) = if opts.cw_square {
            // CW square: (0,0) -> (0,1000) -> (1000,1000) -> (1000,0) (signedArea < 0 = fill)
            ([0, 0, 1000, 0], [0, 1000, 0, -1000])
        } else {
            // Exact square from font-outline.unit.test.ts
            ([0, 1000, 0, -1000], [0, 0, 1000, 0])
        };
        for (i, d) in dx.iter().enumerate() {
            write_i16(&mut square, 18 + i * 2, *d);
        }
        for (i, d) in dy.iter().enumerate() {
            write_i16(&mut square, 26 + i * 2, *d);
        }

        let mut composite = vec![0u8; 20];
        write_i16(&mut composite, 0, -1);
        write_i16(&mut composite, 2, 100);
        write_i16(&mut composite, 4, 200);
        write_i16(&mut composite, 6, 600);
        write_i16(&mut composite, 8, 700);
        write_u16(
            &mut composite,
            10,
            if opts.point_match {
                ARGS_ARE_WORDS | WE_HAVE_A_SCALE
            } else {
                ARGS_ARE_WORDS | ARGS_ARE_XY | WE_HAVE_A_SCALE
            },
        );
        write_u16(&mut composite, 12, 1);
        write_i16(&mut composite, 14, 100);
        write_i16(&mut composite, 16, 200);
        write_i16(&mut composite, 18, 8192); // 0.5 in F2Dot14

        let mut self_ref = vec![0u8; 18];
        write_i16(&mut self_ref, 0, -1);
        write_u16(&mut self_ref, 10, ARGS_ARE_WORDS | ARGS_ARE_XY);
        write_u16(&mut self_ref, 12, 3);

        let glyphs = [Vec::new(), square, composite, self_ref];
        let mut glyf = Vec::new();
        let mut offsets = Vec::new();
        for g in &glyphs {
            offsets.push(glyf.len());
            glyf.extend_from_slice(g);
            if glyf.len() % 2 != 0 {
                glyf.push(0);
            }
        }
        offsets.push(glyf.len());

        let mut loca = vec![0u8; offsets.len() * 2];
        for (i, &off) in offsets.iter().enumerate() {
            write_u16(&mut loca, i * 2, (off / 2) as u16);
        }

        let mut head = vec![0u8; 54];
        write_u32(&mut head, 12, HEAD_MAGIC);
        write_u16(&mut head, 18, 1000);
        write_i16(&mut head, 50, 0);

        let mut maxp = vec![0u8; 6];
        write_u32(&mut maxp, 0, 0x0000_5000);
        write_u16(&mut maxp, 4, glyphs.len() as u16);

        let mut hhea = vec![0u8; 36];
        write_i16(&mut hhea, 4, 800);
        write_i16(&mut hhea, 6, -200);
        write_i16(&mut hhea, 8, 50);
        write_u16(&mut hhea, 34, glyphs.len() as u16);

        let mut hmtx = vec![0u8; glyphs.len() * 4];
        for i in 0..glyphs.len() {
            write_u16(&mut hmtx, i * 4, 1000);
        }

        let cmap = if opts.format12 {
            // Header (12 bytes) + Format 12 subtable (16 + 2 * 12 = 40 bytes)
            let mut c = vec![0u8; 52];
            write_u16(&mut c, 2, 1);
            write_u16(&mut c, 4, 3);
            write_u16(&mut c, 6, 10);
            write_u32(&mut c, 8, 12);
            write_u16(&mut c, 12, 12);
            write_u32(&mut c, 16, 40);
            write_u32(&mut c, 24, 2);
            // Group 0: 0x41..=0x42 -> 1..=2
            write_u32(&mut c, 28, 0x41);
            write_u32(&mut c, 32, 0x42);
            write_u32(&mut c, 36, 1);
            // Group 1: 0x1F600..=0x1F600 -> 1
            write_u32(&mut c, 40, 0x1F600);
            write_u32(&mut c, 44, 0x1F600);
            write_u32(&mut c, 48, 1);
            c
        } else {
            let mut c = vec![0u8; 44];
            write_u16(&mut c, 2, 1);
            write_u16(&mut c, 4, 3);
            write_u16(&mut c, 6, 1);
            write_u32(&mut c, 8, 12);
            write_u16(&mut c, 12, 4);
            write_u16(&mut c, 14, 32);
            write_u16(&mut c, 18, 4);
            write_u16(&mut c, 26, 0x42);
            write_u16(&mut c, 28, 0xffff);
            write_u16(&mut c, 32, 0x41);
            write_u16(&mut c, 34, 0xffff);
            write_u16(&mut c, 36, (1i32 - 0x41i32) as u16);
            write_u16(&mut c, 38, 1);
            c
        };

        let mut tables: Vec<(&[u8; 4], Vec<u8>)> = vec![
            (b"head", head),
            (b"maxp", maxp),
            (b"hhea", hhea),
            (b"hmtx", hmtx),
            (b"loca", loca),
            (b"glyf", glyf),
            (b"cmap", cmap),
        ];
        if opts.vmtx {
            let mut vhea = vec![0u8; 36];
            write_u16(&mut vhea, 34, glyphs.len() as u16);
            let mut vmtx = vec![0u8; glyphs.len() * 4];
            for i in 0..glyphs.len() {
                write_u16(&mut vmtx, i * 4, 1000);
                write_i16(&mut vmtx, i * 4 + 2, 100);
            }
            tables.push((b"vhea", vhea));
            tables.push((b"vmtx", vmtx));
        }
        if opts.variable {
            tables.push((b"fvar", vec![0u8; 16]));
        }
        build_sfnt(&tables)
    }

    fn fixture_path(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/modeling/src/__tests__/fixtures")
            .join(name)
    }

    #[test]
    fn synthetic_composite_cmap_and_error_reasons() {
        let data = synthetic_font(SynthOptions::default());
        let font = parse_truetype_font(&data).expect("valid synthetic font");
        assert_eq!(font.units_per_em, 1000);
        assert_eq!(font.glyph_count, 4);
        assert_eq!(font.ascender, 800);
        assert_eq!(font.descender, -200);
        assert_eq!(font.line_gap, 50);
        assert!(!font.variable);
        assert!(!font.has_vertical_metrics);

        // cmap format 4
        assert_eq!(font.glyph_id(0x41).unwrap(), 1);
        assert_eq!(font.glyph_id(0x42).unwrap(), 2);
        assert_eq!(font.glyph_id(0x43).unwrap(), 0);
        assert_eq!(font.glyph_id(0x10ffff).unwrap(), 0);

        // Composite scale 0.5 + offset (100, 200) -> [100..600] x [200..700]
        let rings = font.glyph_rings(2, 1e-6).unwrap();
        assert_eq!(rings.len(), 1);
        let min_x = rings[0].iter().map(|p| p[0]).fold(f64::INFINITY, f64::min);
        let max_x = rings[0].iter().map(|p| p[0]).fold(f64::NEG_INFINITY, f64::max);
        let min_y = rings[0].iter().map(|p| p[1]).fold(f64::INFINITY, f64::min);
        let max_y = rings[0].iter().map(|p| p[1]).fold(f64::NEG_INFINITY, f64::max);
        assert!((min_x - 100.0).abs() < 1e-6);
        assert!((max_x - 600.0).abs() < 1e-6);
        assert!((min_y - 200.0).abs() < 1e-6);
        assert!((max_y - 700.0).abs() < 1e-6);

        // Recursion limit on self-referencing glyph 3
        let rec_err = font.glyph_rings(3, 0.01).unwrap_err();
        assert_eq!(rec_err.reason, Some(FontErrorReason::RecursionLimit));
        assert_eq!(rec_err.code, "model-invalid-argument");

        // Glyph out of range
        assert_eq!(
            font.glyph_info(-1).unwrap_err().reason,
            Some(FontErrorReason::GlyphOutOfRange)
        );
        assert_eq!(
            font.glyph_info(4).unwrap_err().reason,
            Some(FontErrorReason::GlyphOutOfRange)
        );

        // Missing vertical metrics
        let vert_err = font
            .font_region(
                "A",
                &FontRegionOptions {
                    direction: TextDirection::Vertical,
                    ..FontRegionOptions::default()
                },
            )
            .unwrap_err();
        assert_eq!(vert_err.reason, Some(FontErrorReason::MissingVerticalMetrics));
        assert_eq!(vert_err.code, "model-capability-unavailable");

        // Point-matching composite
        let pm = synthetic_font(SynthOptions {
            point_match: true,
            ..SynthOptions::default()
        });
        let pm_font = parse_truetype_font(&pm).unwrap();
        let pm_err = pm_font.glyph_rings(2, 0.01).unwrap_err();
        assert_eq!(pm_err.reason, Some(FontErrorReason::PointMatchingComposite));
        assert_eq!(pm_err.code, "model-capability-unavailable");

        // Variable font parses but refuses layout
        let var = synthetic_font(SynthOptions {
            variable: true,
            ..SynthOptions::default()
        });
        let var_font = parse_truetype_font(&var).unwrap();
        assert!(var_font.variable);
        let var_err = var_font
            .font_region("A", &FontRegionOptions::default())
            .unwrap_err();
        assert_eq!(var_err.reason, Some(FontErrorReason::VariableFont));
        assert_eq!(var_err.code, "model-capability-unavailable");

        // Format 12 cmap including supplementary Unicode codepoint
        let f12 = synthetic_font(SynthOptions {
            format12: true,
            cw_square: true,
            ..SynthOptions::default()
        });
        let f12_font = parse_truetype_font(&f12).unwrap();
        assert_eq!(f12_font.glyph_id(0x1F600).unwrap(), 1);
        assert_eq!(f12_font.glyph_id(0x1F601).unwrap(), 0);
        let res = f12_font
            .font_region("\u{1F600}B", &FontRegionOptions::default())
            .unwrap();
        assert!(res.missing.is_empty());
        assert_eq!(res.region.len(), 2);
    }

    #[test]
    fn container_and_invalid_option_classification() {
        let cases: [([u8; 12], FontErrorReason, &str); 3] = [
            (
                [0x74, 0x74, 0x63, 0x66, 0, 0, 0, 0, 0, 0, 0, 0],
                FontErrorReason::Collection,
                "model-capability-unavailable",
            ),
            (
                [0x4f, 0x54, 0x54, 0x4f, 0, 0, 0, 0, 0, 0, 0, 0],
                FontErrorReason::CffOutlines,
                "model-capability-unavailable",
            ),
            (
                [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
                FontErrorReason::NotSfnt,
                "model-invalid-argument",
            ),
        ];
        for (bytes, reason, code) in cases {
            let err = parse_truetype_font(&bytes).unwrap_err();
            assert_eq!(err.reason, Some(reason));
            assert_eq!(err.code, code);
        }

        // Invalid layout options
        let data = synthetic_font(SynthOptions {
            cw_square: true,
            ..SynthOptions::default()
        });
        let font = parse_truetype_font(&data).unwrap();
        assert_eq!(
            font.font_region(
                "A",
                &FontRegionOptions {
                    size: Some(0.0),
                    ..FontRegionOptions::default()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            font.font_region(
                "A",
                &FontRegionOptions {
                    tolerance: Some(f64::NAN),
                    ..FontRegionOptions::default()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            font.font_region(
                "A",
                &FontRegionOptions {
                    line_spacing: Some(-1.0),
                    ..FontRegionOptions::default()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
    }

    #[test]
    fn flatten_all_off_curve_contour_and_vertical_layout() {
        // Pure off-curve contour (e.g., 4 off-curve control points forming a closed quadratic spline)
        let raw = RawContour {
            x: vec![0.0, 100.0, 100.0, 0.0],
            y: vec![0.0, 0.0, 100.0, 100.0],
            on: vec![false, false, false, false],
        };
        let mut budget = SegmentBudget::new();
        let ring = flatten_contour(&raw, 0.1, &mut budget).unwrap();
        assert!(ring.len() > 4);
        assert!(signed_area(&ring) > 0.0);

        // Synthetic vertical layout with vhea + vmtx
        let data = synthetic_font(SynthOptions {
            cw_square: true,
            vmtx: true,
            ..SynthOptions::default()
        });
        let font = parse_truetype_font(&data).unwrap();
        assert!(font.has_vertical_metrics);
        let res = font
            .font_region(
                "A\nA",
                &FontRegionOptions {
                    direction: TextDirection::Vertical,
                    align: TextAlign::Center,
                    ..FontRegionOptions::default()
                },
            )
            .unwrap();
        assert_eq!(res.region.len(), 2);
        assert!(res.missing.is_empty());
    }

    #[test]
    fn noto_subset_header_metrics_areapen_layout_and_raster_iou() {
        let ttf_path = fixture_path("NotoSansSC-Bold-subset.ttf");
        if !ttf_path.exists() {
            return;
        }
        let subset = std::fs::read(&ttf_path).expect("read NotoSansSC-Bold-subset.ttf");
        let font = parse_truetype_font(&subset).expect("parse Noto subset");
        assert_eq!(font.units_per_em, 1000);
        assert_eq!(font.glyph_count, 54);
        assert!(!font.variable);
        assert!(font.has_vertical_metrics);
        assert_eq!(font.ascender, 1160);
        assert_eq!(font.descender, -288);

        assert!(font.glyph_id(0x30).unwrap() > 0);
        assert_eq!(font.glyph_id(0x61).unwrap(), 0);
        assert_eq!(font.glyph_id(0x10ffff).unwrap(), 0);

        // Work budget exceeded on curve-heavy '8' at tolerance 1e-9 (matches font-outline.unit.test.ts)
        let budget_err = font
            .font_region(
                "8",
                &FontRegionOptions {
                    tolerance: Some(1e-9),
                    ..FontRegionOptions::default()
                },
            )
            .unwrap_err();
        assert_eq!(budget_err.code, "model-work-budget");

        // Direct segment budget exceeded during flattening on '8' at ultra-fine tolerance
        let gid_eight = font.glyph_id('8' as u32).unwrap() as i32;
        let seg_err = font.glyph_rings(gid_eight, 1e-12).unwrap_err();
        assert_eq!(seg_err.code, "model-work-budget");
        assert_eq!(seg_err.reason, Some(FontErrorReason::SegmentBudget));

        // Verify reference glyphs (0, 8, A, U+5C71, U+95E8)
        let glyphs = ['0', '8', 'A', '\u{5C71}', '\u{95E8}'];
        for ch in glyphs {
            let text = ch.to_string();
            let res = font
                .font_region(&text, &FontRegionOptions::default())
                .expect("font_region");
            assert!(!res.region.is_empty());
            for shape in &res.region {
                assert!(signed_area(&shape.outer) > 0.0);
                for hole in &shape.holes {
                    assert!(signed_area(hole) < 0.0);
                }
            }
        }

        // Missing characters deduplicated and skipped
        let drawn = font
            .font_region("\u{5C71}", &FontRegionOptions::default())
            .unwrap()
            .region
            .len();
        let skipped = font
            .font_region("a\u{5C71}a", &FontRegionOptions::default())
            .unwrap();
        assert_eq!(skipped.missing, vec!["a".to_string()]);
        assert_eq!(skipped.region.len(), drawn);

        // Determinism
        let r1 = font
            .font_region("0\u{5C71}", &FontRegionOptions::default())
            .unwrap();
        let r2 = font
            .font_region("0\u{5C71}", &FontRegionOptions::default())
            .unwrap();
        assert_eq!(r1, r2);

        // Horizontal advance placement
        let gid_a = font.glyph_id('A' as u32).unwrap() as i32;
        let adv_a = f64::from(font.glyph_info(gid_a).unwrap().advance);
        let solo_b = region_bounds(
            &font
                .font_region("8", &FontRegionOptions::default())
                .unwrap()
                .region,
        )
        .unwrap();
        let pair_b = region_bounds(
            &font
                .font_region("A8", &FontRegionOptions::default())
                .unwrap()
                .region,
        )
        .unwrap();
        assert!(((pair_b[2] - solo_b[2]) - adv_a / 1000.0).abs() < 1e-9);

        // Center alignment
        let gid_8 = font.glyph_id('8' as u32).unwrap() as i32;
        let adv_8 = f64::from(font.glyph_info(gid_8).unwrap().advance);
        let centered_b = region_bounds(
            &font
                .font_region(
                    "A8",
                    &FontRegionOptions {
                        align: TextAlign::Center,
                        ..FontRegionOptions::default()
                    },
                )
                .unwrap()
                .region,
        )
        .unwrap();
        let width = (adv_a + adv_8) / 1000.0;
        assert!(((pair_b[0] - centered_b[0]) - width / 2.0).abs() < 1e-9);

        // AreaPen 0.2% gate + contour count + IoU >= 0.9 against font-reference.json
        let ref_path = fixture_path("font-reference.json");
        if ref_path.exists() {
            let ref_text = std::fs::read_to_string(&ref_path).expect("read font-reference.json");
            // Verify AreaPen and contour count for '0', '8', 'A', U+5C71, U+95E8
            // Parse lightweight fields directly without external JSON crates.
            let (grid_size, x0, x1, y0, y1) = parse_ref_grid(&ref_text);
            for ch in glyphs {
                let (ref_area, ref_contours, ref_adv, ref_vadv, ref_tsb) =
                    parse_ref_glyph(&ref_text, ch);
                let gid = font.glyph_id(ch as u32).unwrap() as i32;
                let info = font.glyph_info(gid).unwrap();
                assert_eq!(i64::from(info.advance), ref_adv);
                assert_eq!(i64::from(info.vertical_advance), ref_vadv);
                assert_eq!(
                    i64::from(info.vertical_origin),
                    i64::from(info.bounds.unwrap()[3]) + ref_tsb
                );
                let rings = font.glyph_rings(gid, 0.01).unwrap();
                assert_eq!(rings.len(), ref_contours);
                let total_area: f64 = rings.iter().map(|r| signed_area(r)).sum();
                let rel_err = (total_area.abs() - ref_area.abs()).abs() / ref_area.abs();
                assert!(
                    rel_err < 0.002,
                    "AreaPen error for {:?}: rel_err={}",
                    ch,
                    rel_err
                );

                // Raster IoU >= 0.9
                let rows = parse_ref_raster(&ref_text, ch);
                assert_eq!(rows.len(), grid_size);
                let shapes = font
                    .font_region(&ch.to_string(), &FontRegionOptions::default())
                    .unwrap()
                    .region;
                let mut inter = 0usize;
                let mut union = 0usize;
                for (row, line) in rows.iter().enumerate() {
                    let y = y0
                        + (((grid_size - 1 - row) as f64 + 0.5) / (grid_size as f64)) * (y1 - y0);
                    let bytes = line.as_bytes();
                    for col in 0..grid_size {
                        let x = x0 + ((col as f64 + 0.5) / (grid_size as f64)) * (x1 - x0);
                        let mine = region_contains(&shapes, [x, y]);
                        let theirs = bytes.get(col) == Some(&b'1');
                        if mine && theirs {
                            inter += 1;
                        }
                        if mine || theirs {
                            union += 1;
                        }
                    }
                }
                let iou = (inter as f64) / (union as f64);
                assert!(iou >= 0.9, "IoU for {:?} was {} (< 0.9)", ch, iou);
            }
        }

        // Truncations and 200-round byte corruption fuzzing (must never panic)
        let mut cut = 0usize;
        while cut < subset.len() {
            let _ = parse_truetype_font(&subset[..cut]);
            cut += 97;
        }
        let mut seed: u32 = 0x2f6e2b1;
        for _ in 0..200 {
            seed = seed.wrapping_mul(1103515245).wrapping_add(12345);
            let mut copy = subset.clone();
            let idx = (seed as usize) % copy.len();
            copy[idx] = ((seed >> 8) & 0xff) as u8;
            if let Ok(parsed) = parse_truetype_font(&copy) {
                let _ = parsed.font_region("0\u{5C71}", &FontRegionOptions::default());
            }
        }
    }

    // Minimal pure-std helpers to read values from `font-reference.json` in tests.
    fn json_key_for_char(ch: char) -> String {
        if ch.is_ascii() {
            format!("\"{}\":", ch)
        } else {
            format!("\"\\u{:04x}\":", ch as u32)
        }
    }

    fn extract_f64_after(s: &str, key: &str) -> f64 {
        let pos = s.find(key).unwrap_or_else(|| panic!("missing key {key}"));
        let rest = s[pos + key.len()..].trim_start();
        let end = rest
            .find(|c: char| !matches!(c, '0'..='9' | '-' | '+' | '.' | 'e' | 'E'))
            .unwrap_or(rest.len());
        rest[..end].parse::<f64>().unwrap()
    }

    fn parse_ref_grid(json: &str) -> (usize, f64, f64, f64, f64) {
        let g = &json[json.find("\"grid\"").unwrap()..];
        (
            extract_f64_after(g, "\"size\":") as usize,
            extract_f64_after(g, "\"x0\":") ,
            extract_f64_after(g, "\"x1\":") ,
            extract_f64_after(g, "\"y0\":") ,
            extract_f64_after(g, "\"y1\":") ,
        )
    }

    fn parse_ref_glyph(json: &str, ch: char) -> (f64, usize, i64, i64, i64) {
        let section = &json[json.find("\"glyphs\"").unwrap()..];
        let key_escaped = json_key_for_char(ch);
        let key_literal = format!("\"{}\":", ch);
        let start = section
            .find(&key_literal)
            .or_else(|| section.find(&key_escaped))
            .unwrap_or_else(|| panic!("glyph {:?} missing in reference", ch));
        let sub = &section[start..];
        let end = sub.find('}').unwrap();
        let block = &sub[..end];
        (
            extract_f64_after(block, "\"area\":"),
            extract_f64_after(block, "\"contours\":") as usize,
            extract_f64_after(block, "\"advance\":") as i64,
            extract_f64_after(block, "\"verticalAdvance\":") as i64,
            extract_f64_after(block, "\"topSideBearing\":") as i64,
        )
    }

    fn parse_ref_raster(json: &str, ch: char) -> Vec<String> {
        let section = &json[json.find("\"rasters\"").unwrap()..];
        let key_escaped = json_key_for_char(ch);
        let key_literal = format!("\"{}\":", ch);
        let start = section
            .find(&key_literal)
            .or_else(|| section.find(&key_escaped))
            .unwrap_or_else(|| panic!("raster {:?} missing in reference", ch));
        let sub = &section[start..];
        let lb = sub.find('[').unwrap();
        let rb = sub.find(']').unwrap();
        let inner = &sub[lb + 1..rb];
        let mut rows = Vec::new();
        let mut cur = inner;
        while let Some(q1) = cur.find('"') {
            let rest = &cur[q1 + 1..];
            let q2 = rest.find('"').unwrap();
            rows.push(rest[..q2].to_string());
            cur = &rest[q2 + 1..];
        }
        rows
    }
}
