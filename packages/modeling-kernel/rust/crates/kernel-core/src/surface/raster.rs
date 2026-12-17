//! Pure-`std` supersampled scanline coverage rasterizer, O(W*H) separable prefix-sum
//! box blur, and alpha-over decal compositor.
//!
//! Matches `coverage` / `decalTexture` in `packages/modeling/src/texture.ts` and
//! `boxBlur` in `packages/modeling/src/stamp.ts` bit-for-bit.

use crate::error::KernelError;
use crate::surface::mip::{pack_f64_texture, validate_dim, CONTENT_COLOR};

/// Supersampled scanline even-odd coverage rasterizer in `[0, 1]` per texel for a
/// flattened 2D region drawn into `[x0, y0, x1, y1]`.
///
/// - `ring_offsets`: point-index prefix offsets (`R + 1` entries for `R` closed rings).
/// - `pts_xy`: interleaved `[x0, y0, x1, y1, ...]` coordinates (`2 * N` values).
/// - `supersample`: samples per texel side (`max(1, supersample)`).
#[allow(clippy::too_many_arguments)]
pub fn coverage(
    ring_offsets: &[u32],
    pts_xy: &[f64],
    width: u32,
    height: u32,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    supersample: u32,
) -> Result<Vec<f32>, KernelError> {
    validate_dim("width", width)?;
    validate_dim("height", height)?;
    if !x0.is_finite() || !y0.is_finite() || !x1.is_finite() || !y1.is_finite() {
        return Err(KernelError::invalid_value(
            "rect",
            "rect bounds must be finite",
        ));
    }
    if pts_xy.len() % 2 != 0 {
        return Err(KernelError::invalid_value(
            "pts_xy",
            "pts_xy length must be even",
        ));
    }
    let pt_count = pts_xy.len() / 2;
    let s = supersample.max(1);
    let wu = width as usize;
    let hu = height as usize;
    let su = s as usize;
    let ws = wu
        .checked_mul(su)
        .ok_or_else(|| KernelError::invalid_value("supersample", "width * supersample overflow"))?;
    let hs = hu.checked_mul(su).ok_or_else(|| {
        KernelError::invalid_value("supersample", "height * supersample overflow")
    })?;

    let mut edges: Vec<([f64; 2], [f64; 2])> = Vec::new();
    if ring_offsets.len() >= 2 {
        for pair in ring_offsets.windows(2) {
            let start = pair[0] as usize;
            let end = pair[1] as usize;
            if start > end || end > pt_count {
                return Err(KernelError::invalid_value(
                    "ring_offsets",
                    "ring offsets must be non-decreasing and within pts_xy bounds",
                ));
            }
            let len = end - start;
            if len == 0 {
                continue;
            }
            edges.reserve(len);
            for i in start..end {
                let next = if i + 1 < end { i + 1 } else { start };
                let a = [pts_xy[i * 2], pts_xy[i * 2 + 1]];
                let b = [pts_xy[next * 2], pts_xy[next * 2 + 1]];
                edges.push((a, b));
            }
        }
    }

    let mut out = vec![0.0_f32; wu * hu];
    if edges.is_empty() {
        return Ok(out);
    }

    let sx = (x1 - x0) / (ws as f64);
    let sy = (y1 - y0) / (hs as f64);
    if sx == 0.0 || sy == 0.0 || !sx.is_finite() || !sy.is_finite() {
        return Ok(out);
    }
    let weight = 1.0 / ((su * su) as f64);
    let mut crossings: Vec<f64> = Vec::with_capacity(edges.len().min(64));

    for row in 0..hs {
        let y = y0 + (row as f64 + 0.5) * sy;
        crossings.clear();
        for &(a, b) in &edges {
            if (a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y) {
                crossings.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
            }
        }
        crossings.sort_by(|p, q| p.total_cmp(q));
        let py = row / su;
        let mut k = 0usize;
        while k + 1 < crossings.len() {
            let raw_c0 = ((crossings[k] - x0) / sx - 0.5).ceil();
            let raw_c1 = ((crossings[k + 1] - x0) / sx - 0.5).ceil() - 1.0;
            if !raw_c0.is_nan()
                && !raw_c1.is_nan()
                && raw_c1 >= 0.0
                && raw_c0 <= (ws - 1) as f64
            {
                let c0 = if raw_c0 <= 0.0 { 0usize } else { raw_c0 as usize };
                let c1 = if raw_c1 >= (ws - 1) as f64 {
                    ws - 1
                } else {
                    raw_c1 as usize
                };
                if c0 <= c1 {
                    for c in c0..=c1 {
                        let idx = py * wu + (c / su);
                        out[idx] = ((out[idx] as f64) + weight) as f32;
                    }
                }
            }
            k += 2;
        }
    }

    Ok(out)
}

/// O(W * H) separable prefix-sum centered box filter of `radius` samples per row and column
/// (zero beyond the raster), matching `boxBlur(src, w, h, width)` in `stamp.ts` bit-for-bit.
///
/// Note: `radius` is the filter window width in samples (`1` = identity, `3` = 3-sample box).
pub fn box_blur(
    src: &[f32],
    width: u32,
    height: u32,
    radius: u32,
) -> Result<Vec<f32>, KernelError> {
    validate_dim("width", width)?;
    validate_dim("height", height)?;
    if radius == 0 {
        return Err(KernelError::invalid_value(
            "radius",
            "box blur window must be >= 1",
        ));
    }
    let w = width as usize;
    let h = height as usize;
    let len = w * h;
    if src.len() != len {
        return Err(KernelError::invalid_value(
            "src",
            "src length must equal width * height",
        ));
    }
    if radius == 1 {
        return Ok(src.to_vec());
    }

    let back = (radius / 2) as usize;
    let ahead = (radius as usize) - 1 - back;
    let denom = radius as f64;
    let mut mid = vec![0.0_f32; len];
    let mut out = vec![0.0_f32; len];
    let mut pre = vec![0.0_f64; w.max(h) + 1];

    // Horizontal pass
    for j in 0..h {
        let row = j * w;
        pre[0] = 0.0;
        for i in 0..w {
            pre[i + 1] = pre[i] + (src[row + i] as f64);
        }
        for i in 0..w {
            let lo = i.saturating_sub(back);
            let hi = (i + ahead + 1).min(w);
            mid[row + i] = ((pre[hi] - pre[lo]) / denom) as f32;
        }
    }

    // Vertical pass
    for i in 0..w {
        pre[0] = 0.0;
        for j in 0..h {
            pre[j + 1] = pre[j] + (mid[j * w + i] as f64);
        }
        for j in 0..h {
            let lo = j.saturating_sub(back);
            let hi = (j + ahead + 1).min(h);
            out[j * w + i] = ((pre[hi] - pre[lo]) / denom) as f32;
        }
    }

    Ok(out)
}

/// Alpha-over composite of coverage layers onto a linear RGBA background, then pack into
/// tightly concatenated RGBA8 bytes (with optional mip chain), matching `decalTexture`
/// in `packages/modeling/src/texture.ts` byte-for-byte.
pub fn decal_composite(
    width: u32,
    height: u32,
    bg_rgba: [f64; 4],
    layers: &[(&[f32], [f64; 4])],
    srgb: bool,
    want_mips: bool,
) -> Result<Vec<u8>, KernelError> {
    validate_dim("width", width)?;
    validate_dim("height", height)?;
    let texels = (width as usize) * (height as usize);
    let mut pixels = vec![0.0_f32; texels * 4];
    let bg_f32 = [
        bg_rgba[0] as f32,
        bg_rgba[1] as f32,
        bg_rgba[2] as f32,
        bg_rgba[3] as f32,
    ];
    for i in 0..texels {
        pixels[i * 4..i * 4 + 4].copy_from_slice(&bg_f32);
    }

    for &(cover, rgba) in layers {
        if cover.len() != texels {
            return Err(KernelError::invalid_value(
                "layers",
                "each layer coverage slice must equal width * height",
            ));
        }
        for i in 0..texels {
            let a = (cover[i] as f64).min(1.0) * rgba[3];
            if a == 0.0 {
                continue;
            }
            let base = i * 4;
            for k in 0..3 {
                pixels[base + k] = ((pixels[base + k] as f64) * (1.0 - a) + rgba[k] * a) as f32;
            }
            pixels[base + 3] = ((pixels[base + 3] as f64) * (1.0 - a) + a) as f32;
        }
    }

    let base: Vec<f64> = pixels.iter().map(|&v| v as f64).collect();
    pack_f64_texture(width, height, base, srgb, want_mips, CONTENT_COLOR, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::PI;

    #[test]
    fn coverage_square_and_hole_area_accuracy() {
        // Half-size square [0.25, 0.25]..[0.75, 0.75] inside [0, 0, 1, 1] -> exact 0.25 area
        let sq_offsets = [0u32, 4];
        let sq_pts = [0.25, 0.25, 0.75, 0.25, 0.75, 0.75, 0.25, 0.75];
        let cov = coverage(&sq_offsets, &sq_pts, 32, 32, 0.0, 0.0, 1.0, 1.0, 4).unwrap();
        assert_eq!(cov.len(), 32 * 32);
        let area: f64 = cov.iter().map(|&v| v as f64).sum::<f64>() / (32.0 * 32.0);
        assert!((area - 0.25).abs() < 1e-6, "expected 0.25, got {area}");

        // Outer unit square with inner 0.5x0.5 hole -> exact 0.75 area
        let hole_offsets = [0u32, 4, 8];
        let hole_pts = [
            0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0, // outer
            0.25, 0.25, 0.75, 0.25, 0.75, 0.75, 0.25, 0.75, // hole
        ];
        let cov_hole = coverage(&hole_offsets, &hole_pts, 32, 32, 0.0, 0.0, 1.0, 1.0, 4).unwrap();
        let area_hole: f64 = cov_hole.iter().map(|&v| v as f64).sum::<f64>() / (32.0 * 32.0);
        assert!(
            (area_hole - 0.75).abs() < 1e-6,
            "expected 0.75, got {area_hole}"
        );
    }

    #[test]
    fn coverage_star_polygon_matches_analytical_area() {
        // 5-pointed star centered at (0.5, 0.5), outer radius 0.4, inner radius 0.16
        let r_out = 0.4_f64;
        let r_in = 0.16_f64;
        let mut pts = Vec::with_capacity(20);
        for k in 0..10 {
            let angle = (k as f64) * PI / 5.0;
            let r = if k % 2 == 0 { r_out } else { r_in };
            pts.push(0.5 + r * angle.cos());
            pts.push(0.5 + r * angle.sin());
        }
        // Shoelace analytical area
        let mut shoelace = 0.0_f64;
        for k in 0..10 {
            let n = (k + 1) % 10;
            shoelace += pts[k * 2] * pts[n * 2 + 1] - pts[n * 2] * pts[k * 2 + 1];
        }
        let exact_area = 0.5 * shoelace.abs();

        let offsets = [0u32, 10];
        let cov = coverage(&offsets, &pts, 64, 64, 0.0, 0.0, 1.0, 1.0, 4).unwrap();
        let raster_area: f64 = cov.iter().map(|&v| v as f64).sum::<f64>() / (64.0 * 64.0);
        assert!(
            (raster_area - exact_area).abs() < 2e-3,
            "star area mismatch: raster={raster_area}, exact={exact_area}"
        );
    }

    #[test]
    fn box_blur_symmetry_and_conservation() {
        let w = 15u32;
        let h = 15u32;
        let mut impulse = vec![0.0_f32; (w * h) as usize];
        impulse[(7 * w + 7) as usize] = 1.0;

        // Window = 1 is exact identity
        let id = box_blur(&impulse, w, h, 1).unwrap();
        assert_eq!(id, impulse);

        // Odd window = 5 centered on (7, 7) is perfectly symmetric and conserves total mass = 1.0
        let blurred = box_blur(&impulse, w, h, 5).unwrap();
        let sum: f64 = blurred.iter().map(|&v| v as f64).sum();
        assert!((sum - 1.0).abs() < 1e-5, "mass not conserved: sum={sum}");

        for y in 0..h as usize {
            for x in 0..w as usize {
                let v = blurred[y * w as usize + x];
                let mirror_x = blurred[y * w as usize + (w as usize - 1 - x)];
                let mirror_y = blurred[(h as usize - 1 - y) * w as usize + x];
                assert!((v - mirror_x).abs() < 1e-7);
                assert!((v - mirror_y).abs() < 1e-7);
                let in_support = x >= 5 && x <= 9 && y >= 5 && y <= 9;
                let expected = if in_support { 1.0 / 25.0 } else { 0.0 };
                assert!(
                    (v as f64 - expected).abs() < 1e-6,
                    "at ({x},{y}) expected {expected}, got {v}"
                );
            }
        }
    }

    #[test]
    fn decal_composite_blends_and_packs_mips() {
        let cov_full = vec![1.0_f32; 4 * 4];
        // Background black opaque, layer red 50% alpha -> linear (0.5, 0, 0, 1)
        let bytes = decal_composite(
            4,
            4,
            [0.0, 0.0, 0.0, 1.0],
            &[(&cov_full, [1.0, 0.0, 0.0, 0.5])],
            false,
            true,
        )
        .unwrap();
        // 4x4 + 2x2 + 1x1 = 21 texels * 4 bytes = 84 bytes
        assert_eq!(bytes.len(), 21 * 4);
        for px in bytes.chunks_exact(4) {
            assert_eq!(px, [128, 0, 0, 255]);
        }
    }
}
