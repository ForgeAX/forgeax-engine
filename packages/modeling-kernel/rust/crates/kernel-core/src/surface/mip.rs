//! Pure-`std` deterministic texture mip-chain generation, float32/r16/normal packing,
//! and procedural HDR studio environment synthesis.
//!
//! All transcendental sRGB curves use a deterministic 24-bit square-root chain (`pow_fraction`)
//! rather than platform-dependent `f64::powf`, matching `packages/modeling/src/texture.ts`
//! bit-for-bit across native and WASM targets.

use crate::error::KernelError;

/// Maximum texture width or height supported by the procedural texture kernels.
pub const MAX_TEXTURE_DIM: u32 = 4096;

/// Content kind: linear/sRGB color texture (box-filtered mips).
pub const CONTENT_COLOR: u8 = 0;
/// Content kind: tangent-space normal map (unit-vector average + per-level renormalization).
pub const CONTENT_NORMAL: u8 = 1;
/// Content kind: material-ID palette texture (point-sampled mips).
pub const CONTENT_ID: u8 = 2;

/// Delivery mip layout: base color (sRGB or linear box filter).
pub const LAYOUT_COLOR: u8 = 0;
/// Delivery mip layout: tangent-space normal map (unit average + per-level renormalization).
pub const LAYOUT_NORMAL: u8 = 1;
/// Delivery mip layout: linear ORM/ORMH (box filter + optional Toksvig roughness widening).
pub const LAYOUT_ORMH: u8 = 2;
/// Delivery mip layout: alpha-tested cutout mask (box filter + coverage-preserving alpha).
pub const LAYOUT_MASK: u8 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FilterKind {
    Normal,
    Linear,
    Mask,
    Nearest,
}

/// Byte span and dimensions of a single mip level inside [`MipChainOutput::data`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MipLevelSpan {
    pub width: u32,
    pub height: u32,
    pub byte_offset: u32,
    pub byte_len: u32,
}

/// Packed mip chain with tightly concatenated RGBA8 bytes and per-level metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MipChainOutput {
    pub data: Vec<u8>,
    pub levels: Vec<MipLevelSpan>,
}

pub(crate) fn validate_dim(field: &'static str, value: u32) -> Result<(), KernelError> {
    if value < 1 || value > MAX_TEXTURE_DIM {
        return Err(KernelError::invalid_value(
            field,
            "dimension must be an integer in [1, 4096]",
        ));
    }
    Ok(())
}

/// Exact JS `Math.max(0, Math.min(255, Math.round(v * 255)))` quantization.
#[inline]
pub fn quantize_byte(v: f64) -> u8 {
    if v.is_nan() || v <= 0.0 {
        return 0;
    }
    let r = (v * 255.0).round();
    if r >= 255.0 {
        255
    } else {
        r as u8
    }
}

/// Exact JS `Math.round(Math.max(0, Math.min(1, v)) * 65535)` quantization.
#[inline]
fn quantize_u16(v: f64) -> u16 {
    if v.is_nan() || v <= 0.0 {
        return 0;
    }
    let clamped = v.min(1.0);
    let q = (clamped * 65535.0).round();
    if q >= 65535.0 {
        65535
    } else {
        q as u16
    }
}

#[cfg(test)]
#[inline]
fn clamp_unit(v: f64) -> f64 {
    if v.is_nan() {
        f64::NAN
    } else if v <= 0.0 {
        0.0
    } else if v >= 1.0 {
        1.0
    } else {
        v
    }
}

/// `x^e` for `x` in `(0, 1]` and `e` in `[0, 1)`: product of exact square-root chains (24 bits of `e`).
#[inline]
pub fn pow_fraction(x: f64, e: f64) -> f64 {
    let mut out = 1.0_f64;
    let mut root = x;
    let mut rest = e;
    for _ in 0..24 {
        root = root.sqrt();
        rest *= 2.0;
        if rest >= 1.0 {
            out *= root;
            rest -= 1.0;
        }
    }
    out
}

/// Deterministic linear-to-sRGB transfer function matching `texture.ts` `encodeSrgb`.
#[inline]
pub fn encode_srgb(v: f64) -> f64 {
    if v <= 0.0031308 {
        12.92 * v
    } else {
        1.055 * pow_fraction(v, 1.0 / 2.4) - 0.055
    }
}

/// Deterministic sRGB-to-linear transfer function matching `texture.ts` `decodeSrgb`.
#[inline]
pub fn decode_srgb(v: f64) -> f64 {
    if v <= 0.04045 {
        v / 12.92
    } else {
        let t = (v + 0.055) / 1.055;
        t * t * pow_fraction(t, 0.4)
    }
}

/// Exact 256-entry `decode_srgb(b / 255.0)` table for zero-`sqrt` sRGB byte decoding.
fn decode_srgb_lut() -> &'static [f64; 256] {
    static LUT: std::sync::OnceLock<[f64; 256]> = std::sync::OnceLock::new();
    LUT.get_or_init(|| std::array::from_fn(|i| decode_srgb((i as f64) / 255.0)))
}

/// Exact 255 monotonicity thresholds where `quantize_byte(encode_srgb(v))` steps from `k` to `k + 1`.
fn encode_srgb_thresholds() -> &'static [f64; 255] {
    static THRESHOLDS: std::sync::OnceLock<[f64; 255]> = std::sync::OnceLock::new();
    THRESHOLDS.get_or_init(|| {
        std::array::from_fn(|k| {
            let target = (k + 1) as u8;
            let mut lo = 0.0_f64;
            let mut hi = 1.0_f64;
            for _ in 0..64 {
                let mid = 0.5 * (lo + hi);
                if mid == lo || mid == hi {
                    break;
                }
                if quantize_byte(encode_srgb(mid)) >= target {
                    hi = mid;
                } else {
                    lo = mid;
                }
            }
            hi
        })
    })
}

/// Bit-for-bit equivalent to `quantize_byte(encode_srgb(clamp_unit(v)))` using 8 comparisons
/// instead of 24 `f64::sqrt()` calls.
#[inline]
fn quantize_srgb_byte(v: f64, thresholds: &[f64; 255]) -> u8 {
    if v.is_nan() || v <= 0.0 {
        return 0;
    }
    if v >= 1.0 {
        return 255;
    }
    thresholds.partition_point(|&t| t <= v) as u8
}

/// Toksvig roughness widening: a mean normal of length `len` widens a lobe of perceptual
/// roughness `r`. Matches `texture.ts` `toksvigRoughness` bit-for-bit.
#[inline]
pub fn toksvig_roughness(r: f64, len: f64) -> f64 {
    let alpha = (r * r).max(1e-4);
    let s = 2.0 / (alpha * alpha) - 2.0;
    let l = len.min(1.0).max(1e-6);
    let filtered = (s * l) / (l + s * (1.0 - l));
    (2.0 / (filtered + 2.0)).sqrt().sqrt().min(1.0)
}

/// IEEE-754 binary16 bits of a finite float (round to nearest even; overflow saturates to `0x7bff`).
/// Matches `texture.ts` `half(value)` bit-for-bit.
#[inline]
pub fn f64_to_f16_bits(value: f64) -> u16 {
    let x = (value as f32).to_bits();
    let sign = ((x >> 16) & 0x8000) as u16;
    let exp = (((x >> 23) & 0xff) as i32) - 127 + 15;
    let mant = x & 0x7f_ffff;
    if exp >= 31 {
        return sign | 0x7bff;
    }
    if exp <= 0 {
        if exp < -10 {
            return sign;
        }
        let m = (mant | 0x80_0000) >> (1 - exp);
        return sign | (((m + 0x1000) >> 13) as u16);
    }
    let rounded = ((exp as u32) << 10) | (mant >> 13);
    let rest = mant & 0x1fff;
    let out = if rest > 0x1000 || (rest == 0x1000 && (rounded & 1) == 1) {
        rounded + 1
    } else {
        rounded
    };
    sign | (out as u16)
}

/// Compute mip level dimensions starting from `(width, height)` down to `(1, 1)` when `want_mips`.
pub fn mip_sizes(width: u32, height: u32, want_mips: bool) -> Vec<(u32, u32)> {
    let mut sizes = vec![(width, height)];
    while want_mips {
        let &(w, h) = sizes.last().expect("mip_sizes is non-empty");
        if w == 1 && h == 1 {
            break;
        }
        sizes.push(((w >> 1).max(1), (h >> 1).max(1)));
    }
    sizes
}

/// One 2x2 point step: each texel keeps its top-left source texel.
fn point_down(src: &[f64], w: u32, h: u32) -> Vec<f64> {
    let lw = (w >> 1).max(1) as usize;
    let lh = (h >> 1).max(1) as usize;
    let wu = w as usize;
    let hu = h as usize;
    let mut out = vec![0.0_f64; lw * lh * 4];
    for y in 0..lh {
        let sy = (y * 2).min(hu - 1);
        for x in 0..lw {
            let sx = (x * 2).min(wu - 1);
            let s = (sy * wu + sx) * 4;
            let o = (y * lw + x) * 4;
            out[o..o + 4].copy_from_slice(&src[s..s + 4]);
        }
    }
    out
}

/// One 2x2 box step (edges clamp for odd sizes) over RGBA floats.
/// Preserves the exact `(0,0), (1,0), (0,1), (1,1)` summation order of `texture.ts` `boxDown`.
fn box_down(src: &[f64], w: u32, h: u32) -> Vec<f64> {
    let lw = (w >> 1).max(1) as usize;
    let lh = (h >> 1).max(1) as usize;
    let wu = w as usize;
    let hu = h as usize;
    let mut out = vec![0.0_f64; lw * lh * 4];
    const OFFSETS: [(usize, usize); 4] = [(0, 0), (1, 0), (0, 1), (1, 1)];
    for y in 0..lh {
        for x in 0..lw {
            let o = (y * lw + x) * 4;
            for &(dx, dy) in &OFFSETS {
                let sy = (y * 2 + dy).min(hu - 1);
                let sx = (x * 2 + dx).min(wu - 1);
                let s = (sy * wu + sx) * 4;
                for k in 0..4 {
                    out[o + k] += src[s + k] / 4.0;
                }
            }
        }
    }
    out
}

/// Single-channel 2x2 box step matching channel 0 of [`box_down`] bit-for-bit.
fn box_down_r(src: &[f64], w: u32, h: u32) -> Vec<f64> {
    let lw = (w >> 1).max(1) as usize;
    let lh = (h >> 1).max(1) as usize;
    let wu = w as usize;
    let hu = h as usize;
    let mut out = vec![0.0_f64; lw * lh];
    const OFFSETS: [(usize, usize); 4] = [(0, 0), (1, 0), (0, 1), (1, 1)];
    for y in 0..lh {
        for x in 0..lw {
            let mut acc = 0.0_f64;
            for &(dx, dy) in &OFFSETS {
                let sy = (y * 2 + dy).min(hu - 1);
                let sx = (x * 2 + dx).min(wu - 1);
                acc += src[sy * wu + sx] / 4.0;
            }
            out[y * lw + x] = acc;
        }
    }
    out
}

fn coverage_of(px: &[f64], cutoff: f64, scale: f64) -> f64 {
    let texels = px.len() / 4;
    let mut n = 0usize;
    for i in 0..texels {
        if (px[i * 4 + 3] * scale).min(1.0) >= cutoff {
            n += 1;
        }
    }
    (n as f64) / (texels as f64)
}

fn filter_levels(
    mut base: Vec<f64>,
    sizes: &[(u32, u32)],
    kind: FilterKind,
    cutoff: f64,
) -> Vec<Vec<f64>> {
    if kind == FilterKind::Normal {
        for chunk in base.chunks_exact_mut(4) {
            let x = chunk[0];
            let y = chunk[1];
            let z = chunk[2];
            let len = (x * x + y * y + z * z).sqrt();
            if len > 0.0 {
                chunk[0] = x / len;
                chunk[1] = y / len;
                chunk[2] = z / len;
            } else {
                chunk[0] = 0.0;
                chunk[1] = 0.0;
                chunk[2] = 1.0;
            }
        }
    }
    let target = if kind == FilterKind::Mask {
        coverage_of(&base, cutoff, 1.0)
    } else {
        0.0
    };
    let mut means: Vec<Vec<f64>> = Vec::with_capacity(sizes.len());
    let mut levels: Vec<Vec<f64>> = Vec::with_capacity(sizes.len());
    if kind == FilterKind::Mask {
        means.push(base.clone());
        levels.push(base);
    } else {
        levels.push(base);
    }
    for k in 1..sizes.len() {
        let (w, h) = sizes[k - 1];
        let previous = if kind == FilterKind::Mask {
            &means[k - 1]
        } else {
            &levels[k - 1]
        };
        let mean = if kind == FilterKind::Nearest {
            point_down(previous, w, h)
        } else {
            box_down(previous, w, h)
        };
        if kind != FilterKind::Mask {
            levels.push(mean);
            continue;
        }
        let mut lo = 0.0_f64;
        let mut hi = 256.0_f64;
        for _ in 0..40 {
            let mid = (lo + hi) / 2.0;
            if coverage_of(&mean, cutoff, mid) < target {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let miss_hi = (coverage_of(&mean, cutoff, hi) - target).abs();
        let miss_lo = (coverage_of(&mean, cutoff, lo) - target).abs();
        let scale = if miss_hi <= miss_lo { hi } else { lo };
        let mut out = mean.clone();
        for chunk in out.chunks_exact_mut(4) {
            chunk[3] = (chunk[3] * scale).min(1.0);
        }
        means.push(mean);
        levels.push(out);
    }
    levels
}

fn write_levels_packed(
    levels: &[Vec<f64>],
    sizes: &[(u32, u32)],
    kind: FilterKind,
    srgb: bool,
    roughness_lengths: Option<&[Vec<f64>]>,
) -> MipChainOutput {
    let total_bytes: usize = sizes
        .iter()
        .map(|&(w, h)| (w as usize) * (h as usize) * 4)
        .sum();
    let mut data = vec![0u8; total_bytes];
    let mut spans = Vec::with_capacity(sizes.len());
    let mut offset = 0usize;

    let srgb_thresholds = if srgb {
        Some(encode_srgb_thresholds())
    } else {
        None
    };

    for (k, px) in levels.iter().enumerate() {
        let (w, h) = sizes[k];
        let texels = (w as usize) * (h as usize);
        let byte_len = texels * 4;
        let dst = &mut data[offset..offset + byte_len];
        for i in 0..texels {
            let base = i * 4;
            if kind == FilterKind::Normal {
                let x = px[base];
                let y = px[base + 1];
                let z = px[base + 2];
                let len = (x * x + y * y + z * z).sqrt();
                let (nx, ny, nz) = if len > 0.0 {
                    (x / len, y / len, z / len)
                } else {
                    (0.0, 0.0, 1.0)
                };
                dst[base] = quantize_byte(nx * 0.5 + 0.5);
                dst[base + 1] = quantize_byte(ny * 0.5 + 0.5);
                dst[base + 2] = quantize_byte(nz * 0.5 + 0.5);
                dst[base + 3] = quantize_byte(px[base + 3]);
                continue;
            }
            for c in 0..4 {
                let mut v = px[base + c];
                if c == 1 && k > 0 {
                    if let Some(lengths) = roughness_lengths {
                        v = toksvig_roughness(v, lengths[k][i]);
                    }
                }
                dst[base + c] = if c != 3 {
                    if let Some(thresholds) = srgb_thresholds {
                        quantize_srgb_byte(v, thresholds)
                    } else {
                        quantize_byte(v)
                    }
                } else {
                    quantize_byte(v)
                };
            }
        }
        spans.push(MipLevelSpan {
            width: w,
            height: h,
            byte_offset: offset as u32,
            byte_len: byte_len as u32,
        });
        offset += byte_len;
    }

    MipChainOutput {
        data,
        levels: spans,
    }
}

fn float_base(bytes: &[u8], kind: FilterKind, srgb: bool) -> Vec<f64> {
    let mut base = Vec::with_capacity(bytes.len());
    let lut = if srgb && kind != FilterKind::Normal {
        Some(decode_srgb_lut())
    } else {
        None
    };
    for (i, &b) in bytes.iter().enumerate() {
        let f = if i % 4 == 3 {
            (b as f64) / 255.0
        } else if kind == FilterKind::Normal {
            (b as f64) / 255.0 * 2.0 - 1.0
        } else if let Some(table) = lut {
            table[b as usize]
        } else {
            (b as f64) / 255.0
        };
        base.push(f);
    }
    base
}

/// Pack linear `f64` RGBA texels (normal maps: unit XYZ stored as `v * 0.5 + 0.5`) with optional
/// mip chain, matching `texture.ts` `packTexture` byte-for-byte.
pub fn pack_f64_texture(
    width: u32,
    height: u32,
    mut base: Vec<f64>,
    srgb: bool,
    want_mips: bool,
    content_kind: u8,
    alpha_cutoff: Option<f64>,
) -> Result<Vec<u8>, KernelError> {
    validate_dim("width", width)?;
    validate_dim("height", height)?;
    let expected = (width as usize) * (height as usize) * 4;
    if base.len() != expected {
        return Err(KernelError::invalid_value(
            "values",
            "texel array length must equal width * height * 4",
        ));
    }
    let kind = match content_kind {
        CONTENT_COLOR => {
            if alpha_cutoff.is_some() {
                FilterKind::Mask
            } else {
                FilterKind::Linear
            }
        }
        CONTENT_NORMAL => FilterKind::Normal,
        CONTENT_ID => FilterKind::Nearest,
        _ => {
            return Err(KernelError::invalid_value(
                "content_kind",
                "content_kind must be 0 (color), 1 (normal), or 2 (id)",
            ));
        }
    };
    if kind == FilterKind::Normal {
        for (i, v) in base.iter_mut().enumerate() {
            if i % 4 != 3 {
                *v = *v * 2.0 - 1.0;
            }
        }
    }
    let cutoff = alpha_cutoff.unwrap_or(0.5);
    let sizes = mip_sizes(width, height, want_mips);
    let filtered = filter_levels(base, &sizes, kind, cutoff);
    Ok(write_levels_packed(&filtered, &sizes, kind, srgb, None).data)
}

/// Pack flat linear RGBA `f32` texels into tightly concatenated RGBA8 bytes (with optional mips),
/// matching `texture.ts` `packFloat32Texture` byte-for-byte.
pub fn pack_float32_texture(
    width: u32,
    height: u32,
    values: &[f32],
    srgb: bool,
    want_mips: bool,
    content_kind: u8,
) -> Result<Vec<u8>, KernelError> {
    validate_dim("width", width)?;
    validate_dim("height", height)?;
    let texels = (width as usize) * (height as usize);
    let expected = texels * 4;
    if values.len() != expected {
        return Err(KernelError::invalid_value(
            "values",
            "values length must equal width * height * 4",
        ));
    }
    if content_kind > CONTENT_ID {
        return Err(KernelError::invalid_value(
            "content_kind",
            "content_kind must be 0 (color), 1 (normal), or 2 (id)",
        ));
    }
    if !want_mips {
        let mut data = vec![0u8; expected];
        if content_kind == CONTENT_NORMAL {
            for i in (0..expected).step_by(4) {
                let nx = (values[i] as f64) * 2.0 - 1.0;
                let ny = (values[i + 1] as f64) * 2.0 - 1.0;
                let nz = (values[i + 2] as f64) * 2.0 - 1.0;
                let len = (nx * nx + ny * ny + nz * nz).sqrt();
                let (ux, uy, uz) = if len > 0.0 {
                    (nx / len, ny / len, nz / len)
                } else {
                    (0.0, 0.0, 1.0)
                };
                data[i] = quantize_byte(ux * 0.5 + 0.5);
                data[i + 1] = quantize_byte(uy * 0.5 + 0.5);
                data[i + 2] = quantize_byte(uz * 0.5 + 0.5);
                data[i + 3] = 255;
            }
        } else if srgb {
            let thresholds = encode_srgb_thresholds();
            for i in (0..expected).step_by(4) {
                data[i] = quantize_srgb_byte(values[i] as f64, thresholds);
                data[i + 1] = quantize_srgb_byte(values[i + 1] as f64, thresholds);
                data[i + 2] = quantize_srgb_byte(values[i + 2] as f64, thresholds);
                data[i + 3] = quantize_byte(values[i + 3] as f64);
            }
        } else {
            for i in 0..expected {
                data[i] = quantize_byte(values[i] as f64);
            }
        }
        return Ok(data);
    }

    let mut base: Vec<f64> = values.iter().map(|&v| v as f64).collect();
    if content_kind == CONTENT_NORMAL {
        for chunk in base.chunks_exact_mut(4) {
            let nx = chunk[0] * 2.0 - 1.0;
            let ny = chunk[1] * 2.0 - 1.0;
            let nz = chunk[2] * 2.0 - 1.0;
            let raw_len = (nx * nx + ny * ny + nz * nz).sqrt();
            let len = if raw_len != 0.0 && !raw_len.is_nan() {
                raw_len
            } else {
                1.0
            };
            chunk[0] = (nx / len) * 0.5 + 0.5;
            chunk[1] = (ny / len) * 0.5 + 0.5;
            chunk[2] = (nz / len) * 0.5 + 0.5;
            chunk[3] = 1.0;
        }
    }
    pack_f64_texture(width, height, base, srgb, true, content_kind, None)
}

/// Generate a full RGBA8 delivery mip chain from level 0, matching `texture.ts` `mipChain`
/// across all four layouts (`color`, `normal`, `ormh` with optional Toksvig, `mask`).
pub fn mip_chain(
    width: u32,
    height: u32,
    level0_rgba8: &[u8],
    layout: u8,
    srgb: bool,
    alpha_cutoff: f64,
    normal_level0: Option<&[u8]>,
) -> Result<MipChainOutput, KernelError> {
    validate_dim("width", width)?;
    validate_dim("height", height)?;
    let expected = (width as usize) * (height as usize) * 4;
    if level0_rgba8.len() != expected {
        return Err(KernelError::invalid_value(
            "level0_rgba8",
            "level0_rgba8 length must equal width * height * 4",
        ));
    }
    let kind = match layout {
        LAYOUT_COLOR => FilterKind::Linear,
        LAYOUT_NORMAL => FilterKind::Normal,
        LAYOUT_ORMH => FilterKind::Linear,
        LAYOUT_MASK => FilterKind::Mask,
        _ => {
            return Err(KernelError::invalid_value(
                "layout",
                "layout must be 0 (color), 1 (normal), 2 (ormh), or 3 (mask)",
            ));
        }
    };
    if normal_level0.is_some() && layout != LAYOUT_ORMH {
        return Err(KernelError::invalid_value(
            "normal_level0",
            "roughnessFromNormal belongs to an ormh layout",
        ));
    }
    if layout == LAYOUT_MASK
        && !(alpha_cutoff.is_finite() && alpha_cutoff > 0.0 && alpha_cutoff < 1.0)
    {
        return Err(KernelError::invalid_value(
            "alpha_cutoff",
            "alpha_cutoff must be in (0, 1) on a mask layout",
        ));
    }

    let sizes = mip_sizes(width, height, true);
    let effective_srgb = (layout == LAYOUT_COLOR || layout == LAYOUT_MASK) && srgb;

    let lengths = if let Some(norm_bytes) = normal_level0 {
        if norm_bytes.len() != expected {
            return Err(KernelError::invalid_value(
                "normal_level0",
                "normal_level0 length must equal width * height * 4",
            ));
        }
        let norm_levels = filter_levels(
            float_base(norm_bytes, FilterKind::Normal, false),
            &sizes,
            FilterKind::Normal,
            0.5,
        );
        let computed: Vec<Vec<f64>> = norm_levels
            .iter()
            .map(|m| {
                let count = m.len() / 4;
                let mut out = Vec::with_capacity(count);
                for i in 0..count {
                    let x = m[i * 4];
                    let y = m[i * 4 + 1];
                    let z = m[i * 4 + 2];
                    out.push((x * x + y * y + z * z).sqrt());
                }
                out
            })
            .collect();
        Some(computed)
    } else {
        None
    };

    let filtered = filter_levels(
        float_base(level0_rgba8, kind, effective_srgb),
        &sizes,
        kind,
        alpha_cutoff,
    );
    Ok(write_levels_packed(
        &filtered,
        &sizes,
        kind,
        effective_srgb,
        lengths.as_deref(),
    ))
}

/// Pack single-channel `f32` values into little-endian `r16unorm` bytes with optional linear box
/// mips, matching `texture.ts` `r16Texture` byte-for-byte.
pub fn r16_pack_mips(
    width: u32,
    height: u32,
    values: &[f32],
    want_mips: bool,
) -> Result<Vec<u8>, KernelError> {
    validate_dim("width", width)?;
    validate_dim("height", height)?;
    let expected = (width as usize) * (height as usize);
    if values.len() != expected {
        return Err(KernelError::invalid_value(
            "values",
            "values length must equal width * height",
        ));
    }
    let sizes = mip_sizes(width, height, want_mips);
    let total_bytes: usize = sizes
        .iter()
        .map(|&(w, h)| (w as usize) * (h as usize) * 2)
        .sum();
    let mut data = Vec::with_capacity(total_bytes);
    let mut current: Vec<f64> = values.iter().map(|&v| v as f64).collect();
    for (k, &(w, h)) in sizes.iter().enumerate() {
        if k > 0 {
            let (pw, ph) = sizes[k - 1];
            current = box_down_r(&current, pw, ph);
        }
        debug_assert_eq!(current.len(), (w as usize) * (h as usize));
        for &v in &current {
            let q = quantize_u16(v);
            data.push((q & 0xff) as u8);
            data.push((q >> 8) as u8);
        }
    }
    Ok(data)
}

/// Compute a tileable tangent-space normal map from a height field using central differences,
/// matching `texture.ts` `normalFromHeight` byte-for-byte.
pub fn normal_from_height_central(
    width: u32,
    height: u32,
    heights: &[f64],
    strength: f64,
    want_mips: bool,
) -> Result<Vec<u8>, KernelError> {
    validate_dim("width", width)?;
    validate_dim("height", height)?;
    if !strength.is_finite() {
        return Err(KernelError::invalid_value(
            "strength",
            "strength must be finite",
        ));
    }
    let wu = width as usize;
    let hu = height as usize;
    if heights.len() != wu * hu {
        return Err(KernelError::invalid_value(
            "heights",
            "heights length must equal width * height",
        ));
    }
    let mut base = vec![0.0_f64; wu * hu * 4];
    for y in 0..hu {
        let ym = (y + hu - 1) % hu;
        let yp = (y + 1) % hu;
        for x in 0..wu {
            let xm = (x + wu - 1) % wu;
            let xp = (x + 1) % wu;
            let dx = ((heights[y * wu + xp] - heights[y * wu + xm]) / 2.0) * strength;
            let dy = ((heights[yp * wu + x] - heights[ym * wu + x]) / 2.0) * strength;
            let len = (dx * dx + dy * dy + 1.0).sqrt();
            let o = (y * wu + x) * 4;
            base[o] = (-dx / len) * 0.5 + 0.5;
            base[o + 1] = (-dy / len) * 0.5 + 0.5;
            base[o + 2] = (1.0 / len) * 0.5 + 0.5;
            base[o + 3] = 1.0;
        }
    }
    pack_f64_texture(width, height, base, false, want_mips, CONTENT_NORMAL, None)
}

#[inline]
fn softbox_mask(u: f64, v: f64, cu: f64, cv: f64, hu: f64, hv: f64) -> f64 {
    let du = (((u - cu + 1.5) % 1.0) - 0.5).abs() / hu;
    let dv = (v - cv).abs() / hv;
    let d = du.max(dv);
    if d >= 1.0 {
        0.0
    } else if d < 0.8 {
        1.0
    } else {
        (1.0 - d) / 0.2
    }
}

/// Synthesize the procedural HDR studio equirect environment (`rgba16float`), matching
/// `texture.ts` `studioEnvironment` byte-for-byte.
pub fn studio_environment_f16(
    width: u32,
    softbox: f64,
    wall: f64,
    floor: f64,
) -> Result<Vec<u8>, KernelError> {
    validate_dim("width", width)?;
    if !softbox.is_finite() || !wall.is_finite() || !floor.is_finite() {
        return Err(KernelError::invalid_value(
            "radiance",
            "softbox, wall, and floor radiance values must be finite",
        ));
    }
    let height = (width / 2).max(1);
    let wu = width as usize;
    let hu = height as usize;
    let mut data = vec![0u8; wu * hu * 8];
    let one_h = f64_to_f16_bits(1.0).to_le_bytes();
    for y in 0..hu {
        let v = (y as f64 + 0.5) / (hu as f64);
        for x in 0..wu {
            let u = (x as f64 + 0.5) / (wu as f64);
            let mut r = if v > 0.5 {
                floor
            } else {
                wall * (0.55 + 0.45 * (v / 0.5))
            };
            r += softbox * 0.5 * softbox_mask(u, v, 0.5, 0.04, 0.5, 0.06);
            r += softbox * softbox_mask(u, v, 0.18, 0.3, 0.035, 0.16);
            r += softbox * softbox_mask(u, v, 0.68, 0.33, 0.06, 0.1);
            let o = (y * wu + x) * 8;
            data[o..o + 2].copy_from_slice(&f64_to_f16_bits(r).to_le_bytes());
            data[o + 2..o + 4].copy_from_slice(&f64_to_f16_bits(r * 0.98).to_le_bytes());
            data[o + 4..o + 6].copy_from_slice(&f64_to_f16_bits(r * 0.95).to_le_bytes());
            data[o + 6..o + 8].copy_from_slice(&one_h);
        }
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f16_bits_to_f64(bits: u16) -> f64 {
        let sign = if (bits & 0x8000) != 0 { -1.0 } else { 1.0 };
        let exp = (bits >> 10) & 0x1f;
        let mant = bits & 0x3ff;
        if exp == 0 {
            sign * (mant as f64) * 2.0_f64.powi(-24)
        } else if exp == 31 {
            if mant == 0 {
                sign * f64::INFINITY
            } else {
                f64::NAN
            }
        } else {
            sign * (1.0 + (mant as f64) / 1024.0) * 2.0_f64.powi((exp as i32) - 15)
        }
    }

    #[test]
    fn pow_fraction_and_srgb_edges_and_roundtrip() {
        assert_eq!(pow_fraction(0.0, 0.5), 0.0);
        assert_eq!(pow_fraction(1.0, 0.5), 1.0);
        assert!((pow_fraction(0.5, 0.5) - 0.5_f64.sqrt()).abs() < 1e-12);
        assert!((pow_fraction(0.25, 0.5) - 0.5).abs() < 1e-12);

        assert_eq!(encode_srgb(0.0), 0.0);
        assert_eq!(decode_srgb(0.0), 0.0);
        assert!((encode_srgb(1.0) - 1.0).abs() < 1e-12);
        assert!((decode_srgb(1.0) - 1.0).abs() < 1e-12);

        // Exact 8-bit sRGB roundtrip for every byte value 0..=255
        for b in 0..=255u8 {
            let srgb = (b as f64) / 255.0;
            let lin = decode_srgb(srgb);
            let reencoded = quantize_byte(encode_srgb(lin));
            assert_eq!(reencoded, b, "sRGB roundtrip mismatch at byte {b}");
        }
    }

    #[test]
    fn mip_chain_color_srgb_averages_in_linear_light() {
        // 4x4 checkerboard of pure black (0) and pure white (255) in sRGB:
        // Linear average is 0.5 -> sRGB encode(0.5) ~= 0.735357 -> byte 188 (NOT 128).
        let mut level0 = vec![0u8; 4 * 4 * 4];
        for y in 0..4 {
            for x in 0..4 {
                let v = if (x + y) % 2 == 0 { 255u8 } else { 0u8 };
                let o = (y * 4 + x) * 4;
                level0[o] = v;
                level0[o + 1] = v;
                level0[o + 2] = v;
                level0[o + 3] = 255;
            }
        }
        let chain = mip_chain(4, 4, &level0, LAYOUT_COLOR, true, 0.5, None).unwrap();
        assert_eq!(chain.levels.len(), 3); // 4x4, 2x2, 1x1
        assert_eq!(chain.levels[0].width, 4);
        assert_eq!(chain.levels[1].width, 2);
        assert_eq!(chain.levels[2].width, 1);

        let mip1_off = chain.levels[1].byte_offset as usize;
        let expected_srgb_mid = quantize_byte(encode_srgb(0.5));
        assert_eq!(expected_srgb_mid, 188);
        for i in 0..4 {
            assert_eq!(chain.data[mip1_off + i * 4], expected_srgb_mid);
            assert_eq!(chain.data[mip1_off + i * 4 + 1], expected_srgb_mid);
            assert_eq!(chain.data[mip1_off + i * 4 + 2], expected_srgb_mid);
            assert_eq!(chain.data[mip1_off + i * 4 + 3], 255);
        }
    }

    #[test]
    fn mip_chain_normal_preserves_unit_length() {
        // 4x4 normal map alternating (+0.6, 0, +0.8) and (-0.6, 0, +0.8)
        let mut level0 = vec![0u8; 4 * 4 * 4];
        for y in 0..4 {
            for x in 0..4 {
                let nx: f64 = if (x + y) % 2 == 0 { 0.6 } else { -0.6 };
                let ny: f64 = 0.0;
                let nz: f64 = 0.8;
                let o = (y * 4 + x) * 4;
                level0[o] = quantize_byte(nx * 0.5 + 0.5);
                level0[o + 1] = quantize_byte(ny * 0.5 + 0.5);
                level0[o + 2] = quantize_byte(nz * 0.5 + 0.5);
                level0[o + 3] = 255;
            }
        }
        let chain = mip_chain(4, 4, &level0, LAYOUT_NORMAL, false, 0.5, None).unwrap();
        assert_eq!(chain.levels.len(), 3);
        // On mip 1 and mip 2, mean normal is (0, 0, 0.8), which MUST be renormalized to (0, 0, 1) -> (128, 128, 255).
        for lvl in &chain.levels[1..] {
            let off = lvl.byte_offset as usize;
            let len = lvl.byte_len as usize;
            for px in chain.data[off..off + len].chunks_exact(4) {
                let x = (px[0] as f64) / 255.0 * 2.0 - 1.0;
                let y = (px[1] as f64) / 255.0 * 2.0 - 1.0;
                let z = (px[2] as f64) / 255.0 * 2.0 - 1.0;
                let mag = (x * x + y * y + z * z).sqrt();
                assert!((mag - 1.0).abs() < 0.02, "expected unit normal, got {mag}");
                assert_eq!(px[2], 255);
            }
        }
    }

    #[test]
    fn mip_chain_ormh_toksvig_widens_roughness() {
        let mut ormh = vec![0u8; 4 * 4 * 4];
        let mut norm = vec![0u8; 4 * 4 * 4];
        for y in 0..4 {
            for x in 0..4 {
                let o = (y * 4 + x) * 4;
                ormh[o] = 255; // AO = 1
                ormh[o + 1] = quantize_byte(0.2); // smooth roughness = 0.2
                ormh[o + 2] = 0; // metalness
                ormh[o + 3] = 128; // height

                // Strong opposing normals -> mean normal length < 1 -> Toksvig widens roughness
                let nx: f64 = if (x + y) % 2 == 0 { 0.8 } else { -0.8 };
                let nz: f64 = 0.6;
                norm[o] = quantize_byte(nx * 0.5 + 0.5);
                norm[o + 1] = quantize_byte(0.5);
                norm[o + 2] = quantize_byte(nz * 0.5 + 0.5);
                norm[o + 3] = 255;
            }
        }
        let plain = mip_chain(4, 4, &ormh, LAYOUT_ORMH, false, 0.5, None).unwrap();
        let toksvig = mip_chain(4, 4, &ormh, LAYOUT_ORMH, false, 0.5, Some(&norm)).unwrap();

        // Level 0 roughness stays identical (authored roughness)
        assert_eq!(plain.data[1], toksvig.data[1]);
        // Mip 1 roughness must be strictly higher with Toksvig than plain box average
        let mip1_off = toksvig.levels[1].byte_offset as usize;
        assert!(
            toksvig.data[mip1_off + 1] > plain.data[mip1_off + 1] + 20,
            "expected Toksvig widening: toksvig={} vs plain={}",
            toksvig.data[mip1_off + 1],
            plain.data[mip1_off + 1]
        );
    }

    #[test]
    fn mip_chain_mask_preserves_alpha_coverage() {
        // 16x16 asymmetric soft-edged mask with distinct per-block densities and a
        // high cutoff (0.75) where plain box averaging drops coverage, while
        // LAYOUT_MASK scales alpha via 40-step binary search to preserve level-0 coverage.
        let size = 16usize;
        let mut level0 = vec![0u8; size * size * 4];
        for y in 0..size {
            for x in 0..size {
                let u = (x as f64 + 0.5) / (size as f64);
                let v = (y as f64 + 0.5) / (size as f64);
                let dist = ((u - 0.37).powi(2) * 1.4 + (v - 0.53).powi(2) * 0.9).sqrt();
                let a = ((0.38 - dist) / 0.14).clamp(0.0, 1.0);
                let o = (y * size + x) * 4;
                level0[o] = 180;
                level0[o + 1] = 210;
                level0[o + 2] = 90;
                level0[o + 3] = quantize_byte(a);
            }
        }
        let cutoff = 0.75;
        let mask_chain = mip_chain(16, 16, &level0, LAYOUT_MASK, true, cutoff, None).unwrap();
        let plain_chain = mip_chain(16, 16, &level0, LAYOUT_COLOR, true, cutoff, None).unwrap();
        assert_eq!(mask_chain.levels.len(), 5); // 16, 8, 4, 2, 1

        let cov_at = |chain: &MipChainOutput, lvl_idx: usize| -> f64 {
            let lvl = &chain.levels[lvl_idx];
            let off = lvl.byte_offset as usize;
            let len = lvl.byte_len as usize;
            let texels = len / 4;
            let pass = chain.data[off..off + len]
                .chunks_exact(4)
                .filter(|px| (px[3] as f64) / 255.0 >= cutoff)
                .count();
            (pass as f64) / (texels as f64)
        };
        let cov0 = cov_at(&mask_chain, 0);
        let cov1 = cov_at(&mask_chain, 1);
        let cov2 = cov_at(&mask_chain, 2);
        let plain_cov2 = cov_at(&plain_chain, 2);
        assert!(cov0 > 0.15 && cov0 < 0.6);
        assert!(
            (cov1 - cov0).abs() <= 1.0 / 64.0 + 1e-9,
            "mask mip1 coverage drifted: cov0={cov0}, cov1={cov1}"
        );
        assert!(
            (cov2 - cov0).abs() <= 1.0 / 16.0 + 1e-9,
            "mask mip2 coverage drifted: cov0={cov0}, cov2={cov2}"
        );
        assert!(
            (cov2 - cov0).abs() <= (plain_cov2 - cov0).abs() + 1e-9,
            "mask mip2 should preserve coverage at least as well as plain box"
        );
    }

    #[test]
    fn studio_environment_f16_byte_length_and_finite_values() {
        let data = studio_environment_f16(32, 6.0, 0.35, 0.06).unwrap();
        assert_eq!(data.len(), 32 * 16 * 8);
        let mut max_r = 0.0_f64;
        let mut min_r = f64::INFINITY;
        for px in data.chunks_exact(8) {
            for c in 0..4 {
                let bits = u16::from_le_bytes([px[c * 2], px[c * 2 + 1]]);
                let v = f16_bits_to_f64(bits);
                assert!(v.is_finite() && v >= 0.0, "non-finite or negative f16: {v}");
                if c == 0 {
                    max_r = max_r.max(v);
                    min_r = min_r.min(v);
                }
                if c == 3 {
                    assert_eq!(bits, 0x3c00); // exact 1.0 in f16
                }
            }
        }
        assert!(max_r > 3.0, "expected bright softbox peak, got {max_r}");
        assert!(min_r <= 0.07, "expected dark floor, got {min_r}");
    }

    #[test]
    fn r16_and_normal_from_height_and_pack_float32() {
        // r16 pack with mips
        let vals = vec![0.0_f32, 1.0, 1.0, 0.0];
        let packed = r16_pack_mips(2, 2, &vals, true).unwrap();
        assert_eq!(packed.len(), (4 + 1) * 2);
        let mip1_u16 = u16::from_le_bytes([packed[8], packed[9]]);
        assert_eq!(mip1_u16, 32768); // round(0.5 * 65535) = 32768

        // normal from flat height -> straight +Z (128, 128, 255, 255)
        let flat = vec![0.5_f64; 16];
        let nrm = normal_from_height_central(4, 4, &flat, 2.0, true).unwrap();
        assert_eq!(nrm.len(), (16 + 4 + 1) * 4);
        for px in nrm.chunks_exact(4) {
            assert_eq!(px, [128, 128, 255, 255]);
        }

        // pack_float32_texture ID nearest preserves exact palette entries on mip 1
        let mut id_f32 = vec![0.0_f32; 4 * 4 * 4];
        for i in 0..16 {
            let v = if i % 2 == 0 { 1.0 } else { 0.0 };
            id_f32[i * 4] = v;
            id_f32[i * 4 + 3] = 1.0;
        }
        let id_bytes = pack_float32_texture(4, 4, &id_f32, true, true, CONTENT_ID).unwrap();
        assert_eq!(id_bytes.len(), (16 + 4 + 1) * 4);
        for px in id_bytes.chunks_exact(4) {
            assert!(px[0] == 0 || px[0] == 255, "ID mip blended color: {}", px[0]);
        }
    }

    #[test]
    fn srgb_lut_and_threshold_quantizer_match_exact_pow_fraction() {
        let decode_lut = decode_srgb_lut();
        for b in 0..=255u8 {
            assert_eq!(decode_lut[b as usize].to_bits(), decode_srgb((b as f64) / 255.0).to_bits());
        }
        let thresholds = encode_srgb_thresholds();
        for &t in thresholds.iter() {
            for v in [t, f64::from_bits(t.to_bits() - 1), f64::from_bits(t.to_bits() + 1)] {
                assert_eq!(
                    quantize_srgb_byte(v, thresholds),
                    quantize_byte(encode_srgb(clamp_unit(v))),
                    "threshold mismatch at {v}"
                );
            }
        }
        for i in 0..=100_000 {
            let v = (i as f64) / 100_000.0;
            assert_eq!(
                quantize_srgb_byte(v, thresholds),
                quantize_byte(encode_srgb(clamp_unit(v))),
                "sample mismatch at {v}"
            );
        }
        for v in [-1.0, -0.0, 0.0, 1.0, 2.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(
                quantize_srgb_byte(v, thresholds),
                quantize_byte(encode_srgb(clamp_unit(v))),
                "edge mismatch at {v}"
            );
        }
    }
}
