//! Deterministic UV diagnostic textures: checker texture, UV triangle face-owner
//! rasterization with 8-neighbor 1-texel dilation, and density/stretch heatmaps.
//!
//! Pure-`std` exact port of `packages/modeling/src/uv-textures.ts`.

use crate::error::{KernelError, KernelErrorCode};

/// Largest supported diagnostic UV texture side in texels.
pub const MAX_UV_TEXTURE_SIZE: u32 = 8192;

/// Heatmap metric: texel density ratio against the channel mean (diverging blue-white-red).
pub const HEATMAP_METRIC_DENSITY: u8 = 0;
/// Heatmap metric: island-normalized L-infinity stretch (sequential green-yellow-red).
pub const HEATMAP_METRIC_STRETCH: u8 = 1;

/// RGB color endpoints (0..255 scale) used by [`uv_heatmap_rgba8`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UvHeatmapColors {
    pub blue: [f64; 3],
    pub white: [f64; 3],
    pub red: [f64; 3],
    pub green: [f64; 3],
    pub yellow: [f64; 3],
    pub magenta: [f64; 3],
}

impl Default for UvHeatmapColors {
    fn default() -> Self {
        Self {
            blue: [49.0, 99.0, 210.0],
            white: [240.0, 240.0, 240.0],
            red: [214.0, 48.0, 49.0],
            green: [58.0, 176.0, 92.0],
            yellow: [244.0, 208.0, 63.0],
            magenta: [220.0, 40.0, 220.0],
        }
    }
}

/// Mode and color configuration for [`uv_heatmap_rgba8`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UvHeatmapConfig {
    /// `HEATMAP_METRIC_DENSITY` (0) or `HEATMAP_METRIC_STRETCH` (1).
    pub metric: u8,
    /// Stretch mapped to the top color (must be finite and `> 1.0`).
    pub limit: f64,
    /// Ramp endpoints and collapsed/invalid magenta marker.
    pub colors: UvHeatmapColors,
}

impl UvHeatmapConfig {
    pub fn density() -> Self {
        Self {
            metric: HEATMAP_METRIC_DENSITY,
            limit: 2.0,
            colors: UvHeatmapColors::default(),
        }
    }

    pub fn stretch(limit: f64) -> Self {
        Self {
            metric: HEATMAP_METRIC_STRETCH,
            limit,
            colors: UvHeatmapColors::default(),
        }
    }
}

/// Fixed 8-neighbor dilation order matching `uv-textures.ts` `AROUND`.
const AROUND: [(i32, i32); 8] = [
    (-1, 0),
    (1, 0),
    (0, -1),
    (0, 1),
    (-1, -1),
    (1, -1),
    (-1, 1),
    (1, 1),
];

fn validate_uv_size(size: u32) -> Result<(), KernelError> {
    if size < 1 || size > MAX_UV_TEXTURE_SIZE {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "size",
            "size is an integer in [1, 8192]",
        ));
    }
    Ok(())
}

/// Exact JS `Math.round` for non-negative channel values clamped into `[0, 255]`.
#[inline]
fn js_round_u8(v: f64) -> u8 {
    if v.is_nan() || v <= 0.0 {
        return 0;
    }
    let r = (v + 0.5).floor();
    if r >= 255.0 {
        255
    } else {
        r as u8
    }
}

#[inline]
fn lerp_rgb(a: [f64; 3], b: [f64; 3], t: f64) -> [f64; 3] {
    [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ]
}

/// Diverging blue-white-red ramp over `s` in `[-1, 1]`.
#[inline]
fn diverging(s: f64, colors: &UvHeatmapColors) -> [f64; 3] {
    if s < 0.0 {
        lerp_rgb(colors.white, colors.blue, -s)
    } else {
        lerp_rgb(colors.white, colors.red, s)
    }
}

/// Sequential green-yellow-red ramp over `t` in `[0, 1]`.
#[inline]
fn sequential(t: f64, colors: &UvHeatmapColors) -> [f64; 3] {
    if t < 0.5 {
        lerp_rgb(colors.green, colors.yellow, t * 2.0)
    } else {
        lerp_rgb(colors.yellow, colors.red, (t - 0.5) * 2.0)
    }
}

/// UV test checker texture: `tile_count` x `tile_count` squares whose light squares are
/// position-tinted (red grows with u, green with v). Row 0 is v = 0.
///
/// Matches `uvCheckerTexture` in `packages/modeling/src/uv-textures.ts` byte-for-byte.
pub fn uv_checker_rgba8(size: u32, tile_count: u32) -> Result<Vec<u8>, KernelError> {
    validate_uv_size(size)?;
    if tile_count < 1 || tile_count > size {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "cells",
            "cells is an integer in [1, size]",
        ));
    }
    let s = size as usize;
    let texels = s
        .checked_mul(s)
        .and_then(|t| t.checked_mul(4))
        .ok_or_else(|| KernelError::out_of_memory("size", "checker texture byte size overflow"))?;
    let mut data = vec![0u8; texels];
    let cells_f = tile_count as f64;
    let cell = (size as f64) / cells_f;

    for y in 0..s {
        let cy = ((y as f64) / cell).floor() as i64;
        let g_light = 150 + ((((cy as f64) / cells_f) * 105.0) + 0.5).floor() as i32;
        let g_u8 = g_light.clamp(0, 255) as u8;
        let row = y * s;
        for x in 0..s {
            let cx = ((x as f64) / cell).floor() as i64;
            let light = (cx + cy) % 2 == 0;
            let o = (row + x) * 4;
            if light {
                let r_light = 150 + ((((cx as f64) / cells_f) * 105.0) + 0.5).floor() as i32;
                data[o] = r_light.clamp(0, 255) as u8;
                data[o + 1] = g_u8;
                data[o + 2] = 200;
                data[o + 3] = 255;
            } else {
                data[o] = 45;
                data[o + 1] = 45;
                data[o + 2] = 55;
                data[o + 3] = 255;
            }
        }
    }
    Ok(data)
}

/// Rasterize UV triangles into a `size` x `size` face-owner grid (texel centers inside each
/// triangle, edges included, later triangles overwriting earlier ones) followed by one
/// 8-neighbor 1-texel dilation pass. Uncovered texels hold `-1`.
///
/// - `uv_triangles`: flat `[u0, v0, u1, v1, u2, v2, ...]` (`face_ids.len() * 6` floats).
/// - `face_ids`: owning face ID for each triangle.
///
/// Matches `faceOwners` / `fillTriangle` in `packages/modeling/src/uv-textures.ts` exactly.
pub fn uv_face_owners(
    size: u32,
    uv_triangles: &[f32],
    face_ids: &[i32],
) -> Result<Vec<i32>, KernelError> {
    validate_uv_size(size)?;
    let expected_floats = face_ids.len().checked_mul(6).ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::InvalidArgument,
            "uv_triangles",
            "triangle count overflow",
        )
    })?;
    if uv_triangles.len() != expected_floats {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "uv_triangles",
            "uv_triangles length must equal face_ids.len() * 6",
        ));
    }

    let s = size as usize;
    let texels = s
        .checked_mul(s)
        .ok_or_else(|| KernelError::out_of_memory("size", "owner grid size overflow"))?;
    let mut owner = vec![-1_i32; texels];
    let size_f = size as f64;
    let max_idx_f = (size - 1) as f64;

    for (t, &face_id) in face_ids.iter().enumerate() {
        let base = t * 6;
        let u0 = uv_triangles[base] as f64;
        let v0 = uv_triangles[base + 1] as f64;
        let u1 = uv_triangles[base + 2] as f64;
        let v1 = uv_triangles[base + 3] as f64;
        let u2 = uv_triangles[base + 4] as f64;
        let v2 = uv_triangles[base + 5] as f64;
        if !u0.is_finite()
            || !v0.is_finite()
            || !u1.is_finite()
            || !v1.is_finite()
            || !u2.is_finite()
            || !v2.is_finite()
        {
            return Err(KernelError::degenerate(
                "uv",
                format!("face {face_id} has a non-finite UV corner"),
            ));
        }
        let ax = u0 * size_f;
        let ay = v0 * size_f;
        let bx = u1 * size_f;
        let by = v1 * size_f;
        let cx = u2 * size_f;
        let cy = v2 * size_f;
        let area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        if area == 0.0 || !area.is_finite() {
            continue;
        }
        let sign = if area > 0.0 { 1.0 } else { -1.0 };
        let min_x = (ax.min(bx).min(cx) - 0.5).floor();
        let max_x = (ax.max(bx).max(cx) - 0.5).ceil();
        let min_y = (ay.min(by).min(cy) - 0.5).floor();
        let max_y = (ay.max(by).max(cy) - 0.5).ceil();
        if max_x < 0.0 || min_x > max_idx_f || max_y < 0.0 || min_y > max_idx_f {
            continue;
        }
        let x0 = min_x.max(0.0) as i32;
        let x1 = max_x.min(max_idx_f) as i32;
        let y0 = min_y.max(0.0) as i32;
        let y1 = max_y.min(max_idx_f) as i32;

        for y in y0..=y1 {
            let py = (y as f64) + 0.5;
            let row = (y as usize) * s;
            for x in x0..=x1 {
                let px = (x as f64) + 0.5;
                let inside = sign * ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) >= 0.0
                    && sign * ((cx - bx) * (py - by) - (cy - by) * (px - bx)) >= 0.0
                    && sign * ((ax - cx) * (py - cy) - (ay - cy) * (px - cx)) >= 0.0;
                if inside {
                    owner[row + (x as usize)] = face_id;
                }
            }
        }
    }

    if !owner.iter().any(|&f| f != -1) {
        return Err(KernelError::degenerate(
            "uv",
            "no texel is covered: every UV triangle lies outside [0, 1] or has no area",
        ));
    }

    let mut grown = owner.clone();
    let s_i32 = size as i32;
    for y in 0..s_i32 {
        let row = (y as usize) * s;
        for x in 0..s_i32 {
            let idx = row + (x as usize);
            if owner[idx] != -1 {
                continue;
            }
            for &(dx, dy) in &AROUND {
                let nx = x + dx;
                let ny = y + dy;
                if nx < 0 || ny < 0 || nx >= s_i32 || ny >= s_i32 {
                    continue;
                }
                let f = owner[(ny as usize) * s + (nx as usize)];
                if f != -1 {
                    grown[idx] = f;
                    break;
                }
            }
        }
    }

    Ok(grown)
}

/// Paint a UV density or stretch heatmap RGBA8 image from a pre-rasterized `face_owners` grid
/// and per-face metric values, matching `uvHeatmapTexture` in `packages/modeling/src/uv-textures.ts`
/// pixel-for-pixel.
pub fn uv_heatmap_rgba8(
    size: u32,
    face_owners: &[i32],
    face_metrics: &[f64],
    config: UvHeatmapConfig,
) -> Result<Vec<u8>, KernelError> {
    validate_uv_size(size)?;
    if config.metric != HEATMAP_METRIC_DENSITY && config.metric != HEATMAP_METRIC_STRETCH {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "metric",
            "metric is 0 (density) or 1 (stretch)",
        ));
    }
    if !config.limit.is_finite() || config.limit <= 1.0 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "limit",
            "limit is a finite number above 1",
        ));
    }
    let s = size as usize;
    let texels = s
        .checked_mul(s)
        .ok_or_else(|| KernelError::out_of_memory("size", "heatmap texel count overflow"))?;
    if face_owners.len() != texels {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "face_owners",
            "face_owners length must equal size * size",
        ));
    }
    let byte_len = texels
        .checked_mul(4)
        .ok_or_else(|| KernelError::out_of_memory("size", "heatmap byte size overflow"))?;
    let mut data = vec![0u8; byte_len];
    let colors = &config.colors;

    for (k, &f) in face_owners.iter().enumerate() {
        if f == -1 {
            continue;
        }
        let metric_val = if f >= 0 && (f as usize) < face_metrics.len() {
            face_metrics[f as usize]
        } else {
            f64::NAN
        };
        let rgb = if config.metric == HEATMAP_METRIC_DENSITY {
            if metric_val > 0.0 {
                diverging((metric_val - 1.0) / (metric_val + 1.0), colors)
            } else {
                colors.magenta
            }
        } else if metric_val.is_finite() {
            let t = ((metric_val - 1.0) / (config.limit - 1.0)).clamp(0.0, 1.0);
            sequential(t, colors)
        } else {
            colors.magenta
        };
        let o = k * 4;
        data[o] = js_round_u8(rgb[0]);
        data[o + 1] = js_round_u8(rgb[1]);
        data[o + 2] = js_round_u8(rgb[2]);
        data[o + 3] = 255;
    }

    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn px(data: &[u8], size: usize, x: usize, y: usize) -> [u8; 4] {
        let o = (y * size + x) * 4;
        [data[o], data[o + 1], data[o + 2], data[o + 3]]
    }

    #[test]
    fn uv_checker_matches_ts_reference_bytes() {
        let data = uv_checker_rgba8(64, 8).unwrap();
        assert_eq!(data.len(), 64 * 64 * 4);
        assert_eq!(px(&data, 64, 0, 0), [150, 150, 200, 255]);
        assert_eq!(px(&data, 64, 8, 0), [45, 45, 55, 255]);
        assert_eq!(px(&data, 64, 8, 8)[2], 200);
        assert!(px(&data, 64, 48, 0)[0] > px(&data, 64, 0, 0)[0]);
        assert!(px(&data, 64, 0, 48)[1] > px(&data, 64, 0, 0)[1]);
        assert_eq!(px(&data, 64, 3, 3)[3], 255);

        // Validation errors
        assert!(uv_checker_rgba8(0, 1).is_err());
        assert!(uv_checker_rgba8(16, 32).is_err());
        assert!(uv_checker_rgba8(16, 0).is_err());
        assert!(uv_checker_rgba8(MAX_UV_TEXTURE_SIZE + 1, 8).is_err());
    }

    #[test]
    fn uv_heatmap_density_and_stretch_exact_colors_match_ts_tests() {
        // Matches uv-hygiene.unit.test.ts "uvHeatmapTexture exact colors" (SIZE = 100):
        // Face 0: square [0.1, 0.1]..[0.3, 0.3], density = 2/3
        // Face 1: square [0.5, 0.1]..[0.9, 0.5], density = 4/3
        let size = 100u32;
        let tris: Vec<f32> = vec![
            // Face 0 (2 triangles)
            0.1, 0.1, 0.3, 0.1, 0.3, 0.3, 0.1, 0.1, 0.3, 0.3, 0.1, 0.3, // Face 1 (2 triangles)
            0.5, 0.1, 0.9, 0.1, 0.9, 0.5, 0.5, 0.1, 0.9, 0.5, 0.5, 0.5,
        ];
        let face_ids = [0, 0, 1, 1];
        let owners = uv_face_owners(size, &tris, &face_ids).unwrap();

        let density_metrics = [2.0 / 3.0, 4.0 / 3.0];
        let data = uv_heatmap_rgba8(size, &owners, &density_metrics, UvHeatmapConfig::density())
            .unwrap();
        assert_eq!(px(&data, 100, 20, 20), [202, 212, 234, 255]);
        assert_eq!(px(&data, 100, 70, 30), [236, 213, 213, 255]);
        // Uncovered regions stay transparent, 1-texel dilated rim stays opaque
        assert_eq!(px(&data, 100, 20, 80)[3], 0);
        assert_eq!(px(&data, 100, 70, 80)[3], 0);
        assert_eq!(px(&data, 100, 89, 30)[3], 255);
        assert_eq!(px(&data, 100, 90, 30), [236, 213, 213, 255]);
        assert_eq!(px(&data, 100, 91, 30)[3], 0);
        assert_eq!(px(&data, 100, 9, 20), [202, 212, 234, 255]);
        assert_eq!(px(&data, 100, 8, 20)[3], 0);

        // Stretch test: face 0 at [0.3, 0.6]..[0.7, 0.8] with stretch = sqrt(2),
        // face 1 at [0.1, 0.1]..[0.3, 0.3] with stretch = 1.0
        let stretch_tris: Vec<f32> = vec![
            0.3, 0.6, 0.7, 0.6, 0.7, 0.8, 0.3, 0.6, 0.7, 0.8, 0.3, 0.8, 0.1, 0.1, 0.3, 0.1, 0.3,
            0.3, 0.1, 0.1, 0.3, 0.3, 0.1, 0.3,
        ];
        let owners_s = uv_face_owners(size, &stretch_tris, &face_ids).unwrap();
        let stretch_metrics = [std::f64::consts::SQRT_2, 1.0];
        let data_s =
            uv_heatmap_rgba8(size, &owners_s, &stretch_metrics, UvHeatmapConfig::stretch(2.0))
                .unwrap();
        assert_eq!(px(&data_s, 100, 50, 70), [212, 203, 68, 255]);
        assert_eq!(px(&data_s, 100, 20, 20), [58, 176, 92, 255]);
        assert_eq!(px(&data_s, 100, 50, 20)[3], 0);
    }

    #[test]
    fn uv_face_owners_rejects_non_finite_and_empty_coverage() {
        let nan_tris = [f32::NAN, 0.0, 0.5, 0.0, 0.5, 0.5];
        let err = uv_face_owners(32, &nan_tris, &[0]).unwrap_err();
        assert_eq!(err.code, KernelErrorCode::Degenerate);

        let far_tris = [5.0_f32, 5.0, 5.2, 5.0, 5.2, 5.2];
        let err2 = uv_face_owners(32, &far_tris, &[0]).unwrap_err();
        assert_eq!(err2.code, KernelErrorCode::Degenerate);

        // Collapsed/infinite metric paints magenta
        let tri = [0.0_f32, 0.0, 1.0, 0.0, 1.0, 1.0];
        let owners = uv_face_owners(8, &tri, &[0]).unwrap();
        let d_mag = uv_heatmap_rgba8(8, &owners, &[0.0], UvHeatmapConfig::density()).unwrap();
        assert_eq!(px(&d_mag, 8, 6, 2), [220, 40, 220, 255]);
        let s_mag =
            uv_heatmap_rgba8(8, &owners, &[f64::INFINITY], UvHeatmapConfig::stretch(2.0)).unwrap();
        assert_eq!(px(&s_mag, 8, 6, 2), [220, 40, 220, 255]);
    }
}
