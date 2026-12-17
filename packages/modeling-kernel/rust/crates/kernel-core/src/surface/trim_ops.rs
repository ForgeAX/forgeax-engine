//! Pure-`std` deterministic trim-sheet pixel/grid kernels.
//!
//! Ports the CPU-heavy texel loops from `packages/modeling/src/trim.ts`:
//! - `trim_copy_baked` / `trim_copy_baked_rect`: sRGB decode, linear copy, and nearest palette ID match
//! - `trim_pad_region` / `trim_pad_regions`: edge gutter clamping around sub-rectangles
//! - `trim_rasterize_uv_coverage`: UV triangle coverage mask rasterization (with optional U-strip wrap)
//! - `trim_heightfield_to_maps`: finite-difference tangent-space normals, 8-dir x 8-step horizon AO,
//!   and Laplacian curvature from a sampled height grid
//! - `trim_normalize_curvature`: 95th-percentile magnitude normalization for analytic curvature maps

use std::f64::consts::PI;
use std::sync::OnceLock;

use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::dmath;
use crate::surface::mip::decode_srgb;

/// Largest supported trim-sheet side in texels.
pub const MAX_TRIM_SHEET_SIZE: u32 = 8192;

/// Copy mode for linear maps (`normal`, `ao`, `height`, `curvature`, `emissive`).
pub const TRIM_COPY_LINEAR: u8 = 0;
/// Copy mode for `baseColor` (sRGB-to-linear decode on RGB, linear alpha).
pub const TRIM_COPY_BASE_COLOR: u8 = 1;
/// Copy mode for `materialId` (nearest RGB palette match against authored linear IDs).
pub const TRIM_COPY_MATERIAL_ID: u8 = 2;

/// Horizon AO directions matching `trim.ts` `HORIZON_DIRECTIONS`.
pub const HORIZON_DIRECTIONS: usize = 8;
/// Horizon AO marching steps per direction matching `trim.ts` `HORIZON_STEPS`.
pub const HORIZON_STEPS: usize = 8;

/// Exact 256-entry `decode_srgb(b / 255.0)` lookup table.
fn decode_srgb_lut() -> &'static [f64; 256] {
    static LUT: OnceLock<[f64; 256]> = OnceLock::new();
    LUT.get_or_init(|| std::array::from_fn(|i| decode_srgb((i as f64) / 255.0)))
}

fn validate_sheet_size(size: u32) -> Result<(), KernelError> {
    if size < 1 || size > MAX_TRIM_SHEET_SIZE {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "size",
            "sheet size must be an integer in [1, 8192]",
        ));
    }
    Ok(())
}

fn validate_rect(size: u32, rect: [u32; 4]) -> Result<(), KernelError> {
    let [x0, y0, w, h] = rect;
    if w == 0 || h == 0 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "rect",
            "rect width and height must be >= 1",
        ));
    }
    let x1 = x0
        .checked_add(w)
        .ok_or_else(|| KernelError::invalid_value("rect", "rect x0 + w overflow"))?;
    let y1 = y0
        .checked_add(h)
        .ok_or_else(|| KernelError::invalid_value("rect", "rect y0 + h overflow"))?;
    if x1 > size || y1 > size {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "rect",
            "rect must lie inside [0, size]",
        ));
    }
    Ok(())
}

fn validate_copy_inputs(
    map_kind: u8,
    src_rgba8: &[u8],
    size: u32,
    rect: [u32; 4],
    palette_bytes: &[u8],
    palette_colors: &[f64],
) -> Result<(), KernelError> {
    validate_sheet_size(size)?;
    validate_rect(size, rect)?;
    if map_kind > TRIM_COPY_MATERIAL_ID {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "map_kind",
            "map_kind must be 0 (linear), 1 (baseColor), or 2 (materialId)",
        ));
    }
    let expected_src = (size as usize)
        .checked_mul(size as usize)
        .and_then(|t| t.checked_mul(4))
        .ok_or_else(|| KernelError::out_of_memory("size", "source texture byte size overflow"))?;
    if src_rgba8.len() != expected_src {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "src_rgba8",
            "src_rgba8 length must equal size * size * 4",
        ));
    }
    if palette_bytes.len() % 3 != 0
        || palette_colors.len() % 3 != 0
        || palette_bytes.len() != palette_colors.len()
    {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "palette",
            "palette_bytes and palette_colors must have matching lengths that are multiples of 3",
        ));
    }
    Ok(())
}

#[inline]
fn decode_baked_texel(
    map_kind: u8,
    r: u8,
    g: u8,
    b: u8,
    a: u8,
    palette_bytes: &[u8],
    palette_colors: &[f64],
    srgb_lut: &[f64; 256],
) -> [f64; 4] {
    if map_kind == TRIM_COPY_MATERIAL_ID {
        let ri = r as i32;
        let gi = g as i32;
        let bi = b as i32;
        let mut best_dist = ri * ri + gi * gi + bi * bi;
        let mut color = [0.0_f64, 0.0, 0.0];
        let count = palette_bytes.len() / 3;
        for p in 0..count {
            let base = p * 3;
            let dr = ri - (palette_bytes[base] as i32);
            let dg = gi - (palette_bytes[base + 1] as i32);
            let db = bi - (palette_bytes[base + 2] as i32);
            let d = dr * dr + dg * dg + db * db;
            if d < best_dist {
                best_dist = d;
                color = [
                    palette_colors[base],
                    palette_colors[base + 1],
                    palette_colors[base + 2],
                ];
            }
        }
        return [color[0], color[1], color[2], 1.0];
    }
    if map_kind == TRIM_COPY_BASE_COLOR {
        [
            srgb_lut[r as usize],
            srgb_lut[g as usize],
            srgb_lut[b as usize],
            (a as f64) / 255.0,
        ]
    } else {
        [
            (r as f64) / 255.0,
            (g as f64) / 255.0,
            (b as f64) / 255.0,
            (a as f64) / 255.0,
        ]
    }
}

/// Copy one region's content texels out of a level-0 RGBA8 baked texture into an in-place
/// full-sheet `f64` RGBA plane, matching `trim.ts` `copyBaked` bit-for-bit.
pub fn trim_copy_baked(
    map_kind: u8,
    src_rgba8: &[u8],
    size: u32,
    rect: [u32; 4],
    dst_plane: &mut [f64],
    palette_bytes: &[u8],
    palette_colors: &[f64],
) -> Result<(), KernelError> {
    validate_copy_inputs(
        map_kind,
        src_rgba8,
        size,
        rect,
        palette_bytes,
        palette_colors,
    )?;
    let expected = (size as usize) * (size as usize) * 4;
    if dst_plane.len() != expected {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "dst_plane",
            "dst_plane length must equal size * size * 4",
        ));
    }
    let [x0, y0, w, h] = rect;
    let s = size as usize;
    let lut = decode_srgb_lut();

    for j in (y0 as usize)..((y0 + h) as usize) {
        let row = j * s;
        for i in (x0 as usize)..((x0 + w) as usize) {
            let o = (row + i) * 4;
            let px = decode_baked_texel(
                map_kind,
                src_rgba8[o],
                src_rgba8[o + 1],
                src_rgba8[o + 2],
                src_rgba8[o + 3],
                palette_bytes,
                palette_colors,
                lut,
            );
            dst_plane[o..o + 4].copy_from_slice(&px);
        }
    }
    Ok(())
}

/// Extract and decode one region's content texels from a level-0 RGBA8 baked texture into
/// a compact row-major `w * h * 4` `f64` RGBA vector.
pub fn trim_copy_baked_rect(
    map_kind: u8,
    src_rgba8: &[u8],
    size: u32,
    rect: [u32; 4],
    palette_bytes: &[u8],
    palette_colors: &[f64],
) -> Result<Vec<f64>, KernelError> {
    validate_copy_inputs(
        map_kind,
        src_rgba8,
        size,
        rect,
        palette_bytes,
        palette_colors,
    )?;
    let [x0, y0, w, h] = rect;
    let s = size as usize;
    let wu = w as usize;
    let hu = h as usize;
    let lut = decode_srgb_lut();
    let mut out = vec![0.0_f64; wu * hu * 4];

    for dj in 0..hu {
        let src_row = ((y0 as usize) + dj) * s;
        let dst_row = dj * wu;
        for di in 0..wu {
            let so = (src_row + (x0 as usize) + di) * 4;
            let doff = (dst_row + di) * 4;
            let px = decode_baked_texel(
                map_kind,
                src_rgba8[so],
                src_rgba8[so + 1],
                src_rgba8[so + 2],
                src_rgba8[so + 3],
                palette_bytes,
                palette_colors,
                lut,
            );
            out[doff..doff + 4].copy_from_slice(&px);
        }
    }
    Ok(out)
}

/// Region padding descriptor for [`trim_pad_region`] and [`trim_pad_regions`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrimPadRect {
    pub x0: u32,
    pub y0: u32,
    pub w: u32,
    pub h: u32,
    pub padding: u32,
    pub tile_u: bool,
}

/// Edge padding: every texel within `padding / 2` outside a region repeats its nearest
/// content texel. Works over RGBA8 (`u8`), RGBA `f32`, or RGBA `f64` atlases (`4` channels
/// per texel), matching `trim.ts` `padRegion` exactly.
pub fn trim_pad_region<T: Copy>(
    plane: &mut [T],
    size: u32,
    rect: TrimPadRect,
) -> Result<(), KernelError> {
    validate_sheet_size(size)?;
    validate_rect(size, [rect.x0, rect.y0, rect.w, rect.h])?;
    let s = size as usize;
    let expected = s
        .checked_mul(s)
        .and_then(|t| t.checked_mul(4))
        .ok_or_else(|| KernelError::out_of_memory("size", "plane length overflow"))?;
    if plane.len() != expected {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "plane",
            "plane length must equal size * size * 4",
        ));
    }

    let s_i = size as i32;
    let x0 = rect.x0 as i32;
    let y0 = rect.y0 as i32;
    let w = rect.w as i32;
    let h = rect.h as i32;
    let half = (rect.padding / 2) as i32;
    let xa = if rect.tile_u { 0 } else { (x0 - half).max(0) };
    let xb = if rect.tile_u {
        s_i
    } else {
        (x0 + w + half).min(s_i)
    };
    let ya = (y0 - half).max(0);
    let yb = (y0 + h + half).min(s_i);

    for j in ya..yb {
        let sj = j.clamp(y0, y0 + h - 1) as usize;
        let dst_row = (j as usize) * s;
        let src_row = sj * s;
        for i in xa..xb {
            if i >= x0 && i < x0 + w && j >= y0 && j < y0 + h {
                continue;
            }
            let si = i.clamp(x0, x0 + w - 1) as usize;
            let from = (src_row + si) * 4;
            let to = (dst_row + (i as usize)) * 4;
            let px = [
                plane[from],
                plane[from + 1],
                plane[from + 2],
                plane[from + 3],
            ];
            plane[to..to + 4].copy_from_slice(&px);
        }
    }
    Ok(())
}

/// Apply [`trim_pad_region`] for each region in order over one shared atlas buffer.
pub fn trim_pad_regions<T: Copy>(
    plane: &mut [T],
    size: u32,
    rects: &[TrimPadRect],
) -> Result<(), KernelError> {
    validate_sheet_size(size)?;
    let expected = (size as usize)
        .checked_mul(size as usize)
        .and_then(|t| t.checked_mul(4))
        .ok_or_else(|| KernelError::out_of_memory("size", "plane length overflow"))?;
    if plane.len() != expected {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "plane",
            "plane length must equal size * size * 4",
        ));
    }
    for &rect in rects {
        trim_pad_region(plane, size, rect)?;
    }
    Ok(())
}

/// Mark texels of `rect` (`[x0, y0, w, h]`) whose centers are covered by any UV triangle
/// in `uv_triangles` (flat `[u0, v0, u1, v1, u2, v2, ...]`, 6 `f64`s per triangle).
/// Strips (`tile_u = true`) wrap columns modulo `w` and skip spans wider than `4 * size`.
///
/// Matches `rasterize` in `packages/modeling/src/trim.ts` bit-for-bit.
pub fn trim_rasterize_uv_coverage_into(
    size: u32,
    rect: [u32; 4],
    tile_u: bool,
    uv_triangles: &[f64],
    mask: &mut [u8],
) -> Result<(), KernelError> {
    validate_sheet_size(size)?;
    validate_rect(size, rect)?;
    if uv_triangles.len() % 6 != 0 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "uv_triangles",
            "uv_triangles length must be a multiple of 6",
        ));
    }
    let [x0_u, y0_u, w_u, h_u] = rect;
    let wu = w_u as usize;
    let hu = h_u as usize;
    if mask.len() != wu * hu {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "mask",
            "mask length must equal rect w * h",
        ));
    }

    let size_f = size as f64;
    let x0 = x0_u as i64;
    let y0 = y0_u as i64;
    let w = w_u as i64;
    let h = h_u as i64;
    let max_u_span = 4 * (size as i64);

    for tri in uv_triangles.chunks_exact(6) {
        if !tri.iter().all(|v| v.is_finite()) {
            continue;
        }
        let ax = tri[0] * size_f;
        let ay = tri[1] * size_f;
        let bx = tri[2] * size_f;
        let by = tri[3] * size_f;
        let cx = tri[4] * size_f;
        let cy = tri[5] * size_f;
        let area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
        if area == 0.0 || !area.is_finite() {
            continue;
        }
        let min_x = (ax.min(bx).min(cx) - 0.5).floor();
        let max_x = (ax.max(bx).max(cx) - 0.5).ceil();
        let min_y = (ay.min(by).min(cy) - 0.5).floor();
        let max_y = (ay.max(by).max(cy) - 0.5).ceil();
        if max_y < (y0 as f64) || min_y > ((y0 + h - 1) as f64) {
            continue;
        }
        if !tile_u && (max_x < (x0 as f64) || min_x > ((x0 + w - 1) as f64)) {
            continue;
        }
        let j0 = (min_y as i64).max(y0);
        let j1 = (max_y as i64).min(y0 + h - 1);
        let raw_i0 = min_x as i64;
        let raw_i1 = max_x as i64;
        if tile_u && raw_i1.saturating_sub(raw_i0) > max_u_span {
            continue;
        }
        let (i0, i1) = if tile_u {
            (raw_i0, raw_i1)
        } else {
            (raw_i0.max(x0), raw_i1.min(x0 + w - 1))
        };

        for j in j0..=j1 {
            let y = (j as f64) + 0.5;
            let row = ((j - y0) as usize) * wu;
            for i in i0..=i1 {
                let x = (i as f64) + 0.5;
                let e0 = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
                let e1 = (cx - bx) * (y - by) - (cy - by) * (x - bx);
                let e2 = (ax - cx) * (y - cy) - (ay - cy) * (x - cx);
                let inside = if area > 0.0 {
                    e0 >= 0.0 && e1 >= 0.0 && e2 >= 0.0
                } else {
                    e0 <= 0.0 && e1 <= 0.0 && e2 <= 0.0
                };
                if !inside {
                    continue;
                }
                let col = if tile_u {
                    (i - x0).rem_euclid(w)
                } else {
                    i - x0
                };
                if col < 0 || col >= w {
                    continue;
                }
                mask[row + (col as usize)] = 1;
            }
        }
    }
    Ok(())
}

/// Allocate and rasterize a UV triangle coverage mask (`0` or `1` per texel) for `rect`.
pub fn trim_rasterize_uv_coverage(
    size: u32,
    rect: [u32; 4],
    tile_u: bool,
    uv_triangles: &[f64],
) -> Result<Vec<u8>, KernelError> {
    validate_sheet_size(size)?;
    validate_rect(size, rect)?;
    let len = (rect[2] as usize)
        .checked_mul(rect[3] as usize)
        .ok_or_else(|| KernelError::out_of_memory("rect", "mask length overflow"))?;
    let mut mask = vec![0u8; len];
    trim_rasterize_uv_coverage_into(size, rect, tile_u, uv_triangles, &mut mask)?;
    Ok(mask)
}

/// Parameters for [`trim_heightfield_to_maps`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrimHeightfieldParams {
    /// World meters per texel along u (`S / (w - 2 * iu)`).
    pub ds: f64,
    /// World meters per texel along v (`T / (h - 2 * iv)`).
    pub dt: f64,
    /// Half the encoded height range in meters (`0.5 + h / (2 * height_range)`).
    pub height_range: f64,
    /// Horizon AO reach in meters.
    pub ao_distance: f64,
    /// Horizon AO minimum elevation angle in degrees (default `15.0` in `trim.ts`).
    pub ao_bias_deg: f64,
    /// True for `'u'` strips that wrap horizontally.
    pub tile_u: bool,
    /// Explicit positive curvature normalization range, or `<= 0.0` to compute the 95th percentile.
    pub curvature_range: f64,
}

/// Output maps computed by [`trim_heightfield_to_maps`].
#[derive(Debug, Clone, PartialEq)]
pub struct TrimHeightfieldMaps {
    /// Encoded tangent-space normals `[nx*0.5+0.5, ny*0.5+0.5, nz*0.5+0.5]` (`w * h * 3` floats).
    pub normals_rgb: Vec<f32>,
    /// Cosine-weighted horizon ambient occlusion in `[0, 1]` (`w * h` floats).
    pub ao: Vec<f32>,
    /// Encoded signed height in `[0, 1]` (`w * h` floats).
    pub height_norm: Vec<f32>,
    /// Normalized curvature in `[0, 1]` (`w * h` floats).
    pub curvature_norm: Vec<f32>,
    /// Raw signed mean Laplacian curvature (`w * h` `f64` values, for multi-region normalization).
    pub curvature_raw: Vec<f64>,
    /// Effective positive normalization range used for `curvature_norm`.
    pub curvature_range: f64,
}

#[inline]
fn sample_grid_bilinear(
    grid: &[f32],
    w: usize,
    h: usize,
    fx: f64,
    fy: f64,
    tile_u: bool,
) -> f64 {
    let wf = w as f64;
    let hf = h as f64;
    let (x0, x1, tx) = if tile_u {
        let wx = fx.rem_euclid(wf);
        let ix = wx.floor() as usize;
        let x0 = ix % w;
        let x1 = (x0 + 1) % w;
        (x0, x1, wx - (ix as f64))
    } else {
        let cx = fx.clamp(0.0, (wf - 1.0).max(0.0));
        let ix = cx.floor() as usize;
        let x0 = ix.min(w - 1);
        let x1 = (x0 + 1).min(w - 1);
        (x0, x1, cx - (x0 as f64))
    };
    let cy = fy.clamp(0.0, (hf - 1.0).max(0.0));
    let iy = cy.floor() as usize;
    let y0 = iy.min(h - 1);
    let y1 = (y0 + 1).min(h - 1);
    let ty = cy - (y0 as f64);

    let h00 = grid[y0 * w + x0] as f64;
    let h10 = grid[y0 * w + x1] as f64;
    let h01 = grid[y1 * w + x0] as f64;
    let h11 = grid[y1 * w + x1] as f64;
    let top = h00 + (h10 - h00) * tx;
    let bot = h01 + (h11 - h01) * tx;
    top + (bot - top) * ty
}

#[inline]
fn sample_texel_discrete(
    grid: &[f32],
    w: usize,
    h: usize,
    x: isize,
    y: isize,
    tile_u: bool,
) -> f64 {
    let xi = if tile_u {
        x.rem_euclid(w as isize) as usize
    } else {
        x.clamp(0, (w as isize) - 1) as usize
    };
    let yi = y.clamp(0, (h as isize) - 1) as usize;
    grid[yi * w + xi] as f64
}

/// Normalize raw signed curvature values using either an explicit positive `external_range`
/// or the 95th-percentile magnitude of all non-NaN entries (falling back to `1.0`).
///
/// Matches the curvature normalization loop in `packages/modeling/src/trim.ts` lines 1431-1452.
/// Non-finite/NaN entries map to the neutral `0.5` background value.
pub fn trim_normalize_curvature(raw_curvature: &[f64], external_range: f64) -> (Vec<f64>, f64) {
    let mut range = if external_range.is_finite() && external_range > 0.0 {
        external_range
    } else {
        0.0
    };
    if !(range > 0.0) {
        let mut mags: Vec<f64> = raw_curvature
            .iter()
            .copied()
            .filter(|c| !c.is_nan())
            .map(f64::abs)
            .collect();
        mags.sort_by(f64::total_cmp);
        range = if mags.is_empty() {
            0.0
        } else {
            let idx = ((((mags.len() - 1) as f64) * 0.95).floor() as usize).min(mags.len() - 1);
            mags[idx]
        };
        if !(range > 0.0) || !range.is_finite() {
            range = 1.0;
        }
    }

    let mut normalized = Vec::with_capacity(raw_curvature.len());
    for &raw in raw_curvature {
        if raw.is_nan() {
            normalized.push(0.5);
        } else {
            let c = (0.5 + (0.5 * raw) / range).clamp(0.0, 1.0);
            normalized.push(c);
        }
    }
    (normalized, range)
}

/// Compute tangent-space normals (finite differences), 8-dir x 8-step cosine-weighted
/// horizon AO, normalized height, and Laplacian curvature (+ 95th-percentile normalization)
/// from a TS-sampled dense `f32` height grid.
///
/// Matches `rasterizeField` and curvature normalization in `packages/modeling/src/trim.ts`.
pub fn trim_heightfield_to_maps(
    height_grid: &[f32],
    width: u32,
    height: u32,
    params: TrimHeightfieldParams,
) -> Result<TrimHeightfieldMaps, KernelError> {
    validate_sheet_size(width)?;
    validate_sheet_size(height)?;
    if !params.ds.is_finite() || params.ds <= 0.0 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "ds",
            "ds must be a positive finite spacing",
        ));
    }
    if !params.dt.is_finite() || params.dt <= 0.0 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "dt",
            "dt must be a positive finite spacing",
        ));
    }
    if !params.height_range.is_finite() || params.height_range <= 0.0 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "height_range",
            "height_range must be a positive finite length",
        ));
    }
    if !params.ao_distance.is_finite() || params.ao_distance <= 0.0 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "ao_distance",
            "ao_distance must be a positive finite length",
        ));
    }
    if !params.ao_bias_deg.is_finite() || params.ao_bias_deg < 0.0 || params.ao_bias_deg >= 90.0 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "ao_bias_deg",
            "ao_bias_deg must be finite in [0, 90)",
        ));
    }

    let w = width as usize;
    let h = height as usize;
    let texels = w
        .checked_mul(h)
        .ok_or_else(|| KernelError::out_of_memory("size", "heightfield texel count overflow"))?;
    if height_grid.len() != texels {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "height_grid",
            "height_grid length must equal width * height",
        ));
    }
    for &v in height_grid {
        if !v.is_finite() {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "height_grid",
                "an analytic height is finite everywhere",
            ));
        }
    }

    let sin_bias = dmath::sin((params.ao_bias_deg * PI) / 180.0);
    let floor = sin_bias * sin_bias;
    let inv_one_minus_floor = if 1.0 - floor > 0.0 {
        1.0 / (1.0 - floor)
    } else {
        0.0
    };
    let dirs: [(f64, f64); HORIZON_DIRECTIONS] = std::array::from_fn(|d| {
        let a = (2.0 * PI * (d as f64)) / (HORIZON_DIRECTIONS as f64);
        (dmath::cos(a), dmath::sin(a))
    });

    let ds = params.ds;
    let dt = params.dt;
    let ds2 = ds * ds;
    let dt2 = dt * dt;
    let inv_2h = 1.0 / (2.0 * params.height_range);

    let mut normals_rgb = vec![0.0_f32; texels * 3];
    let mut ao = vec![0.0_f32; texels];
    let mut height_norm = vec![0.0_f32; texels];
    let mut curvature_raw = vec![0.0_f64; texels];

    for j in 0..h {
        let jf = j as f64;
        let ji = j as isize;
        let row = j * w;
        for i in 0..w {
            let idx = row + i;
            let if64 = i as f64;
            let ii = i as isize;
            let here = height_grid[idx] as f64;

            // 1. Finite-difference tangent-space normal (+x along u, +y along v)
            let hx_p = sample_grid_bilinear(height_grid, w, h, if64 + 0.5, jf, params.tile_u);
            let hx_m = sample_grid_bilinear(height_grid, w, h, if64 - 0.5, jf, params.tile_u);
            let hy_p = sample_grid_bilinear(height_grid, w, h, if64, jf + 0.5, params.tile_u);
            let hy_m = sample_grid_bilinear(height_grid, w, h, if64, jf - 0.5, params.tile_u);
            let gx = (hx_p - hx_m) / ds;
            let gy = (hy_p - hy_m) / dt;
            let len = (gx * gx + gy * gy + 1.0).sqrt();
            let nx = -gx / len;
            let ny = -gy / len;
            let nz = 1.0 / len;
            let n_off = idx * 3;
            normals_rgb[n_off] = (nx * 0.5 + 0.5) as f32;
            normals_rgb[n_off + 1] = (ny * 0.5 + 0.5) as f32;
            normals_rgb[n_off + 2] = (nz * 0.5 + 0.5) as f32;

            // 2. Signed height encoding
            height_norm[idx] = (0.5 + here * inv_2h).clamp(0.0, 1.0) as f32;

            // 3. 8-dir x 8-step cosine-weighted horizon AO
            let mut occluded = 0.0_f64;
            for &(cx, cy) in &dirs {
                let mut best = 0.0_f64;
                for step in 1..=HORIZON_STEPS {
                    let r = (params.ao_distance * (step as f64)) / (HORIZON_STEPS as f64);
                    let sx = if64 + (cx * r) / ds;
                    let sy = jf + (cy * r) / dt;
                    let sh = sample_grid_bilinear(height_grid, w, h, sx, sy, params.tile_u);
                    let rise = (sh - here) / r;
                    if rise > best {
                        best = rise;
                    }
                }
                let sin2 = (best * best) / (1.0 + best * best);
                let excess = sin2 - floor;
                if excess > 0.0 {
                    occluded += excess;
                }
            }
            let ao_val = (1.0 - (occluded / (HORIZON_DIRECTIONS as f64)) * inv_one_minus_floor)
                .clamp(0.0, 1.0);
            ao[idx] = ao_val as f32;

            // 4. Laplacian mean curvature
            let h_xp = sample_texel_discrete(height_grid, w, h, ii + 1, ji, params.tile_u);
            let h_xm = sample_texel_discrete(height_grid, w, h, ii - 1, ji, params.tile_u);
            let h_yp = sample_texel_discrete(height_grid, w, h, ii, ji + 1, params.tile_u);
            let h_ym = sample_texel_discrete(height_grid, w, h, ii, ji - 1, params.tile_u);
            curvature_raw[idx] =
                -((h_xp - 2.0 * here + h_xm) / ds2 + (h_yp - 2.0 * here + h_ym) / dt2) / 2.0;
        }
    }

    let (curv_norm_f64, curvature_range) =
        trim_normalize_curvature(&curvature_raw, params.curvature_range);
    let curvature_norm: Vec<f32> = curv_norm_f64.into_iter().map(|v| v as f32).collect();

    Ok(TrimHeightfieldMaps {
        normals_rgb,
        ao,
        height_norm,
        curvature_norm,
        curvature_raw,
        curvature_range,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copy_baked_linear_srgb_and_palette_match_exact() {
        let size = 4u32;
        let mut src = vec![0u8; 4 * 4 * 4];
        // Put known texel at (1, 2): RGBA = (188, 128, 0, 255)
        let o = (2 * 4 + 1) * 4;
        src[o..o + 4].copy_from_slice(&[188, 128, 0, 255]);

        // Linear copy
        let mut plane = vec![0.0_f64; 4 * 4 * 4];
        trim_copy_baked(TRIM_COPY_LINEAR, &src, size, [1, 2, 1, 1], &mut plane, &[], &[]).unwrap();
        assert!((plane[o] - 188.0 / 255.0).abs() < 1e-12);
        assert!((plane[o + 1] - 128.0 / 255.0).abs() < 1e-12);
        assert_eq!(plane[o + 2], 0.0);
        assert_eq!(plane[o + 3], 1.0);

        // sRGB baseColor decode
        let mut plane_srgb = vec![0.0_f64; 4 * 4 * 4];
        trim_copy_baked(
            TRIM_COPY_BASE_COLOR,
            &src,
            size,
            [1, 2, 1, 1],
            &mut plane_srgb,
            &[],
            &[],
        )
        .unwrap();
        assert_eq!(plane_srgb[o].to_bits(), decode_srgb(188.0 / 255.0).to_bits());
        assert_eq!(
            plane_srgb[o + 1].to_bits(),
            decode_srgb(128.0 / 255.0).to_bits()
        );
        assert_eq!(plane_srgb[o + 3], 1.0);

        // Material ID nearest palette match
        let pal_bytes = [180u8, 130, 5, 10, 200, 200];
        let pal_colors = [0.5_f64, 0.25, 0.0, 0.01, 0.75, 0.8];
        let rect_out = trim_copy_baked_rect(
            TRIM_COPY_MATERIAL_ID,
            &src,
            size,
            [1, 2, 1, 1],
            &pal_bytes,
            &pal_colors,
        )
        .unwrap();
        assert_eq!(rect_out, vec![0.5, 0.25, 0.0, 1.0]);
    }

    #[test]
    fn pad_region_clamps_gutter_in_rgba8_and_f64() {
        let size = 8u32;
        let mut plane = vec![0u8; 8 * 8 * 4];
        // Fill content rect [2, 2, 4, 4] with position-encoded colors
        for j in 2..6 {
            for i in 2..6 {
                let o = (j * 8 + i) * 4;
                plane[o] = (i * 10) as u8;
                plane[o + 1] = (j * 10) as u8;
                plane[o + 2] = 99;
                plane[o + 3] = 255;
            }
        }
        trim_pad_region(
            &mut plane,
            size,
            TrimPadRect {
                x0: 2,
                y0: 2,
                w: 4,
                h: 4,
                padding: 4, // half = 2 -> covers [0..8, 0..8]
                tile_u: false,
            },
        )
        .unwrap();
        // Corner (0, 0) clamps to (2, 2)
        assert_eq!(&plane[0..4], &[20, 20, 99, 255]);
        // Top edge (4, 1) clamps to (4, 2)
        let o_top = (8 + 4) * 4;
        assert_eq!(&plane[o_top..o_top + 4], &[40, 20, 99, 255]);
        // Bottom-right corner (7, 7) clamps to (5, 5)
        let o_br = (7 * 8 + 7) * 4;
        assert_eq!(&plane[o_br..o_br + 4], &[50, 50, 99, 255]);
    }

    #[test]
    fn rasterize_uv_coverage_handles_cell_and_u_strip_wrap() {
        // Cell [0, 0, 10, 10] in a 10x10 sheet: full quad (2 tris) covers all 100 texels
        let quad = [
            0.0_f64, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 1.0,
        ];
        let mask = trim_rasterize_uv_coverage(10, [0, 0, 10, 10], false, &quad).unwrap();
        assert_eq!(mask.iter().map(|&b| b as usize).sum::<usize>(), 100);

        // Strip wrapping across u in [1.0, 1.5] wraps into columns [0..5)
        let wrapped = [
            1.0_f64, 0.0, 1.5, 0.0, 1.5, 1.0, 1.0, 0.0, 1.5, 1.0, 1.0, 1.0,
        ];
        let mask_u = trim_rasterize_uv_coverage(10, [0, 0, 10, 10], true, &wrapped).unwrap();
        assert_eq!(mask_u.iter().map(|&b| b as usize).sum::<usize>(), 50);
        for j in 0..10 {
            for i in 0..10 {
                assert_eq!(mask_u[j * 10 + i], if i < 5 { 1 } else { 0 });
            }
        }
    }

    #[test]
    fn heightfield_maps_match_flat_slope_bowl_and_dome_physics() {
        let w = 16u32;
        let h = 16u32;
        let params = TrimHeightfieldParams {
            ds: 0.05,
            dt: 0.05,
            height_range: 0.1,
            ao_distance: 0.15,
            ao_bias_deg: 15.0,
            tile_u: false,
            curvature_range: 0.0,
        };

        // 1. Flat plane -> normal=(0.5, 0.5, 1.0), ao=1.0, height=0.5, curvature=0.5
        let flat = vec![0.0_f32; (w * h) as usize];
        let mf = trim_heightfield_to_maps(&flat, w, h, params).unwrap();
        assert_eq!(mf.curvature_range, 1.0);
        for idx in 0..(w * h) as usize {
            assert!((mf.normals_rgb[idx * 3] - 0.5).abs() < 1e-6);
            assert!((mf.normals_rgb[idx * 3 + 1] - 0.5).abs() < 1e-6);
            assert!((mf.normals_rgb[idx * 3 + 2] - 1.0).abs() < 1e-6);
            assert!((mf.ao[idx] - 1.0).abs() < 1e-6);
            assert!((mf.height_norm[idx] - 0.5).abs() < 1e-6);
            assert!((mf.curvature_norm[idx] - 0.5).abs() < 1e-6);
        }

        // 2. Steep concave bowl h(s, t) = 4.0 * ((s - c)^2 + (t - c)^2)
        // At r = 0.15, rise = 4.0 * 0.15 = 0.6 (~31 deg > 15 deg bias), so center is occluded
        // and Laplacian curvature at center is -(8 + 8) / 2 = -8.0 (< 0.5 normalized).
        let mut bowl = vec![0.0_f32; (w * h) as usize];
        for j in 0..h as usize {
            for i in 0..w as usize {
                let s = (i as f64 - 7.5) * params.ds;
                let t = (j as f64 - 7.5) * params.dt;
                bowl[j * w as usize + i] = (4.0 * (s * s + t * t)) as f32;
            }
        }
        let mb = trim_heightfield_to_maps(&bowl, w, h, params).unwrap();
        let center = 7 * (w as usize) + 7;
        assert!(
            mb.curvature_raw[center] < -7.5 && mb.curvature_raw[center] > -8.5,
            "expected Laplacian curvature ~ -8.0, got {}",
            mb.curvature_raw[center]
        );
        assert!(mb.curvature_norm[center] < 0.5);
        assert!(mb.ao[center] < 1.0, "steep bowl center must be occluded");

        // 3. Convex dome: negated bowl -> positive curvature (> 0.5) and AO == 1.0 at apex
        let dome: Vec<f32> = bowl.iter().map(|&v| -v).collect();
        let md = trim_heightfield_to_maps(&dome, w, h, params).unwrap();
        assert!(md.curvature_raw[center] > 7.5 && md.curvature_raw[center] < 8.5);
        assert!(md.curvature_norm[center] > 0.5);
        // Apex at (7, 7) is the highest point -> nothing rises above it -> AO == 1.0
        assert!((md.ao[center] - 1.0).abs() < 1e-6);
    }

    #[test]
    fn normalize_curvature_95th_percentile_matches_ts_formula() {
        // 20 values 1..=20 + NaN: sorted mags has length 20, idx = floor(19 * 0.95) = 18 -> mag 19
        let mut raw = vec![f64::NAN];
        for k in 1..=20 {
            raw.push(k as f64);
        }
        let (norm, range) = trim_normalize_curvature(&raw, 0.0);
        assert_eq!(range, 19.0);
        assert_eq!(norm[0], 0.5); // NaN -> neutral 0.5
        assert!((norm[19] - 1.0).abs() < 1e-12); // raw=19 -> 0.5 + 0.5*(19/19) = 1.0
        assert_eq!(norm[20], 1.0); // raw=20 clamped to 1.0
    }
}
