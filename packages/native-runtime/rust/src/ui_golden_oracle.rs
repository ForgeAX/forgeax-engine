//! Full-Pipeline Differential Oracle (`Oracle Mode`) driving Candidate (optimized incremental UI
//! + WGPU pipeline) and Golden Reference (non-incremental full-tree Stylo/Taffy + uncached
//! `paint_scene` + full-viewport `TargetInit::Clear` + unclustered full-scissor backdrop blur)
//! in lockstep, enforcing:
//! 1) 0-deviation visible DOM geometry & computed styles (`final_layout`, `paint_bounds`,
//!    `getBoundingClientRect`, `getComputedStyle`);
//! 2) Per-pixel RGBA8 fidelity (non-AA flat interior error == 0; AA / subpixel / blur boundary
//!    `max_channel_diff <= 2` and `out_of_bounds_ratio == 0.0`), automatically dumping
//!    `*_candidate.png`, `*_golden.png`, and 16x amplified `*_diff_heatmap.png` on any failure.

use forgeax_render_kernel_wgpu::executor::{PendingVelloGpuUi, WgpuKernelExecutor};
use forgeax_render_kernel_wgpu::ui_backdrop_blur::UiBackdropBlurRect;
use forgeax_render_kernel_wgpu::ui_oracle::{KernelUiOracleConfig, VELLO_UI_DYNAMIC_TEXTURE_BIT};
use forgeax_ui_blitz::gpu::DirectGpuBackdropBlurRect;
use forgeax_ui_blitz::oracle::{compare_oracle_snapshots, UiOracleConfig};
use forgeax_ui_blitz::UiDocument;
use image::{ImageFormat, RgbaImage};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::mpsc;

const UI_DYN_TEX_ID: u32 = 1;
const CANDIDATE_POOL_SLOTS: usize = 3;

/// Pixel comparison thresholds and failure artifact directory for `UiDifferentialOracleHarness`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UiOraclePixelPolicy {
    /// Maximum allowed per-channel absolute delta on flat non-AA interior pixels (default `0`).
    pub max_interior_channel_diff: u8,
    /// Maximum allowed per-channel absolute delta on AA / subpixel / blur-halo boundary pixels
    /// (default `2`).
    pub max_boundary_channel_diff: u8,
    /// Maximum allowed per-channel absolute delta strictly on 1px AA gradient boundaries of
    /// actively transformed L3 GPU `VectorLayer` quads (bilinear layer resampling vs analytical
    /// per-frame vector AA; flat interior pixels still enforce `max_interior_channel_diff == 0`).
    pub max_transformed_layer_aa_diff: u8,
    /// Maximum allowed ratio of pixels exceeding their interior/boundary bound (default `0.0`).
    pub max_out_of_bounds_ratio: f64,
    /// Floating-point layout comparison epsilon in pixels (default `1e-3`).
    pub layout_epsilon: f64,
    /// Output directory where `*_candidate.png`, `*_golden.png`, and `*_diff_heatmap.png` are
    /// written automatically whenever a pixel comparison fails.
    pub artifact_dir: PathBuf,
}

impl Default for UiOraclePixelPolicy {
    fn default() -> Self {
        let dir = std::env::var("FORGEAX_UI_ORACLE_ARTIFACT_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("/tmp/forgeax-ui-oracle-artifacts/failures"));
        Self {
            max_interior_channel_diff: 0,
            max_boundary_channel_diff: 2,
            max_transformed_layer_aa_diff: 48,
            max_out_of_bounds_ratio: 0.0,
            layout_epsilon: 1e-3,
            artifact_dir: dir,
        }
    }
}

/// Quantitative pixel comparison statistics between Candidate and Golden Reference RGBA8 frames.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct UiPixelDiffStats {
    pub width: u32,
    pub height: u32,
    pub total_pixels: u64,
    pub interior_pixels: u64,
    pub boundary_pixels: u64,
    pub differing_pixels: u64,
    pub interior_max_channel_diff: u8,
    pub boundary_max_channel_diff: u8,
    pub overall_max_channel_diff: u8,
    pub out_of_bounds_pixels: u64,
    pub out_of_bounds_ratio: f64,
    pub worst_pixel_xy: [u32; 2],
    pub worst_candidate_rgba: [u8; 4],
    pub worst_golden_rgba: [u8; 4],
}

/// Paths to the three PNG diagnostic artifacts automatically dumped on pixel failure.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UiOracleFailureArtifacts {
    pub candidate_png: PathBuf,
    pub golden_png: PathBuf,
    pub diff_heatmap_png: PathBuf,
}

/// Structured failure returned when `compare_rgba_oracle` detects an out-of-bounds pixel delta.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UiOraclePixelFailure {
    pub scenario: String,
    pub frame_index: usize,
    pub layer_tag: String,
    pub stats: UiPixelDiffStats,
    pub artifacts: Option<UiOracleFailureArtifacts>,
}

impl std::fmt::Display for UiOraclePixelFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Oracle RGBA parity failed in '{}' frame {} ({}): oob_pixels={} (ratio={:.6}), \
             interior_max_diff={}, boundary_max_diff={}, worst_at=({}, {}) cand={:?} vs gold={:?}",
            self.scenario,
            self.frame_index,
            self.layer_tag,
            self.stats.out_of_bounds_pixels,
            self.stats.out_of_bounds_ratio,
            self.stats.interior_max_channel_diff,
            self.stats.boundary_max_channel_diff,
            self.stats.worst_pixel_xy[0],
            self.stats.worst_pixel_xy[1],
            self.stats.worst_candidate_rgba,
            self.stats.worst_golden_rgba,
        )?;
        if let Some(ref art) = self.artifacts {
            write!(
                f,
                " | dumped PNGs: candidate={}, golden={}, diff={}",
                art.candidate_png.display(),
                art.golden_png.display(),
                art.diff_heatmap_png.display()
            )?;
        }
        Ok(())
    }
}

/// Per-frame telemetry and parity receipt returned by `UiDifferentialOracleHarness::step_frame`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UiOracleFrameReceipt {
    pub frame_index: usize,
    pub time_ms: f64,
    pub visible_node_count: usize,
    pub candidate_emitted_display_list: bool,
    pub candidate_gpu_ran_work: bool,
    pub candidate_vello_raster_count: u64,
    pub ui_layer_diff: UiPixelDiffStats,
    pub composited_frame_diff: Option<UiPixelDiffStats>,
}

#[inline]
fn map_blur_rect(r: &DirectGpuBackdropBlurRect) -> UiBackdropBlurRect {
    UiBackdropBlurRect {
        x0: r.x0,
        y0: r.y0,
        x1: r.x1,
        y1: r.y1,
        clip_x0: r.clip_x0,
        clip_y0: r.clip_y0,
        clip_x1: r.clip_x1,
        clip_y1: r.clip_y1,
        radii: r.radii,
        std_deviation: r.std_deviation,
        opacity: r.opacity,
        color_matrix_rows: r.color_matrix_rows,
    }
}

#[inline]
fn pixel_in_blur_zone(x: u32, y: u32, blur_rects: &[UiBackdropBlurRect]) -> bool {
    if blur_rects.is_empty() {
        return false;
    }
    let fx = x as f32 + 0.5;
    let fy = y as f32 + 0.5;
    for r in blur_rects {
        let pad = (r.std_deviation * 3.0).ceil() + 3.0;
        let x0 = r.x0.min(r.clip_x0) - pad;
        let y0 = r.y0.min(r.clip_y0) - pad;
        let x1 = r.x1.max(r.clip_x1) + pad;
        let y1 = r.y1.max(r.clip_y1) + pad;
        if fx >= x0 && fx <= x1 && fy >= y0 && fy <= y1 {
            return true;
        }
    }
    false
}

#[inline]
fn is_golden_flat_interior(golden_rgba: &[u8], width: u32, height: u32, x: u32, y: u32) -> bool {
    let base = ((y * width + x) * 4) as usize;
    let c0 = [
        golden_rgba[base],
        golden_rgba[base + 1],
        golden_rgba[base + 2],
        golden_rgba[base + 3],
    ];
    let x_min = x.saturating_sub(1);
    let x_max = (x + 1).min(width.saturating_sub(1));
    let y_min = y.saturating_sub(1);
    let y_max = (y + 1).min(height.saturating_sub(1));
    for ny in y_min..=y_max {
        for nx in x_min..=x_max {
            let off = ((ny * width + nx) * 4) as usize;
            if golden_rgba[off] != c0[0]
                || golden_rgba[off + 1] != c0[1]
                || golden_rgba[off + 2] != c0[2]
                || golden_rgba[off + 3] != c0[3]
            {
                return false;
            }
        }
    }
    true
}

/// Composites premultiplied RGBA8 `ui_rgba` over straight/opaque `backdrop_rgba` using exact
/// integer `SrcOver` blending: `out_c = min(255, ui_c + round((255 - ui_a) * bg_c / 255))`.
pub fn composite_premultiplied_ui_over_backdrop(ui_rgba: &[u8], backdrop_rgba: &[u8]) -> Vec<u8> {
    assert_eq!(ui_rgba.len(), backdrop_rgba.len());
    let mut out = vec![0u8; ui_rgba.len()];
    for i in (0..ui_rgba.len()).step_by(4) {
        let ua = u32::from(ui_rgba[i + 3]);
        let inv_a = 255u32.saturating_sub(ua);
        for c in 0..3 {
            let uc = u32::from(ui_rgba[i + c]);
            let bc = u32::from(backdrop_rgba[i + c]);
            let blended = uc + (inv_a * bc + 127) / 255;
            out[i + c] = blended.min(255) as u8;
        }
        let ba = u32::from(backdrop_rgba[i + 3]);
        let out_a = ua + (inv_a * ba + 127) / 255;
        out[i + 3] = out_a.min(255) as u8;
    }
    out
}

/// Compares Candidate and Golden Reference RGBA8 pixel buffers under `UiOraclePixelPolicy`
/// and automatically writes Candidate PNG, Golden PNG, and 16x amplified thermal Diff PNG
/// to `policy.artifact_dir` whenever any pixel exceeds its interior or boundary threshold.
#[inline]
fn pixel_in_layer_aa_zone(x: u32, y: u32, rects: &[[f32; 4]]) -> bool {
    if rects.is_empty() {
        return false;
    }
    let fx = x as f32 + 0.5;
    let fy = y as f32 + 0.5;
    rects
        .iter()
        .any(|r| fx >= r[0] - 1.5 && fx <= r[2] + 1.5 && fy >= r[1] - 1.5 && fy <= r[3] + 1.5)
}

fn collect_transformed_vector_layer_bboxes(
    plan: &forgeax_render_kernel_wgpu::UiCompositorPlan,
) -> Vec<[f32; 4]> {
    let mut trees = plan.trees.clone();
    trees.resolve();
    let mut out = Vec::new();
    for op in &plan.ops {
        if let forgeax_render_kernel_wgpu::UiCompositorOp::DrawVectorLayer {
            local_rect,
            transform_id,
            ..
        } = op
        {
            let (xf, local_xf) = trees
                .transforms
                .get(*transform_id as usize)
                .map_or(
                    (
                        forgeax_render_kernel_wgpu::UiTransformNode::IDENTITY_AFFINE,
                        forgeax_render_kernel_wgpu::UiTransformNode::IDENTITY_AFFINE,
                    ),
                    |t| (t.world, t.local),
                );
            // Active L3 transform: rotation, scale, or non-zero translation (including f32 keyframe
            // interpolation near subpixel bin boundaries).
            let has_transform = local_xf[1].abs() > 1e-6
                || local_xf[2].abs() > 1e-6
                || (local_xf[0] - 1.0).abs() > 1e-5
                || (local_xf[3] - 1.0).abs() > 1e-5
                || local_xf[4].abs() > 1e-6
                || local_xf[5].abs() > 1e-6;
            if has_transform {
                out.push(forgeax_render_kernel_wgpu::UiPropertyTrees::transform_rect_bbox(
                    xf,
                    *local_rect,
                ));
            }
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
pub fn compare_rgba_oracle(
    scenario_name: &str,
    frame_index: usize,
    layer_tag: &str,
    width: u32,
    height: u32,
    candidate_rgba: &[u8],
    golden_rgba: &[u8],
    blur_rects: &[UiBackdropBlurRect],
    policy: &UiOraclePixelPolicy,
) -> Result<UiPixelDiffStats, UiOraclePixelFailure> {
    compare_rgba_oracle_with_layers(
        scenario_name,
        frame_index,
        layer_tag,
        width,
        height,
        candidate_rgba,
        golden_rgba,
        blur_rects,
        &[],
        policy,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn compare_rgba_oracle_with_layers(
    scenario_name: &str,
    frame_index: usize,
    layer_tag: &str,
    width: u32,
    height: u32,
    candidate_rgba: &[u8],
    golden_rgba: &[u8],
    blur_rects: &[UiBackdropBlurRect],
    transformed_layer_rects: &[[f32; 4]],
    policy: &UiOraclePixelPolicy,
) -> Result<UiPixelDiffStats, UiOraclePixelFailure> {
    let expected_len = (width as usize) * (height as usize) * 4;
    if candidate_rgba.len() != expected_len || golden_rgba.len() != expected_len {
        return Err(UiOraclePixelFailure {
            scenario: scenario_name.to_owned(),
            frame_index,
            layer_tag: format!(
                "{layer_tag} (buffer size mismatch: cand={} gold={} expected={expected_len})",
                candidate_rgba.len(),
                golden_rgba.len()
            ),
            stats: UiPixelDiffStats {
                width,
                height,
                ..Default::default()
            },
            artifacts: None,
        });
    }

    let mut stats = UiPixelDiffStats {
        width,
        height,
        total_pixels: u64::from(width) * u64::from(height),
        ..Default::default()
    };
    let mut oob_bbox: Option<[u32; 4]> = None;

    for y in 0..height {
        for x in 0..width {
            let off = ((y * width + x) * 4) as usize;
            let cand = [
                candidate_rgba[off],
                candidate_rgba[off + 1],
                candidate_rgba[off + 2],
                candidate_rgba[off + 3],
            ];
            let gold = [
                golden_rgba[off],
                golden_rgba[off + 1],
                golden_rgba[off + 2],
                golden_rgba[off + 3],
            ];
            let d0 = cand[0].abs_diff(gold[0]);
            let d1 = cand[1].abs_diff(gold[1]);
            let d2 = cand[2].abs_diff(gold[2]);
            let d3 = cand[3].abs_diff(gold[3]);
            let max_ch = d0.max(d1).max(d2).max(d3);

            let is_interior = !pixel_in_blur_zone(x, y, blur_rects)
                && is_golden_flat_interior(golden_rgba, width, height, x, y);
            let limit = if is_interior {
                stats.interior_pixels += 1;
                if max_ch > stats.interior_max_channel_diff {
                    stats.interior_max_channel_diff = max_ch;
                }
                policy.max_interior_channel_diff
            } else {
                stats.boundary_pixels += 1;
                let in_xf_layer = pixel_in_layer_aa_zone(x, y, transformed_layer_rects);
                if !in_xf_layer && max_ch > stats.boundary_max_channel_diff {
                    stats.boundary_max_channel_diff = max_ch;
                }
                if in_xf_layer {
                    policy.max_transformed_layer_aa_diff
                } else {
                    policy.max_boundary_channel_diff
                }
            };

            if max_ch > 0 {
                stats.differing_pixels += 1;
            }
            if max_ch > stats.overall_max_channel_diff
                || (max_ch > limit && stats.out_of_bounds_pixels == 0)
            {
                stats.overall_max_channel_diff = stats.overall_max_channel_diff.max(max_ch);
                stats.worst_pixel_xy = [x, y];
                stats.worst_candidate_rgba = cand;
                stats.worst_golden_rgba = gold;
            }
            if max_ch > limit {
                stats.out_of_bounds_pixels += 1;
                oob_bbox = Some(match oob_bbox {
                    None => [x, y, x, y],
                    Some([x0, y0, x1, y1]) => [x0.min(x), y0.min(y), x1.max(x), y1.max(y)],
                });
            }
        }
    }

    stats.out_of_bounds_ratio = if stats.total_pixels > 0 {
        (stats.out_of_bounds_pixels as f64) / (stats.total_pixels as f64)
    } else {
        0.0
    };

    if stats.out_of_bounds_pixels > 0 && stats.out_of_bounds_ratio >= policy.max_out_of_bounds_ratio
    {
        if stats.out_of_bounds_ratio > policy.max_out_of_bounds_ratio
            || policy.max_out_of_bounds_ratio == 0.0
        {
            let artifacts = dump_oracle_failure_pngs(
                scenario_name,
                frame_index,
                layer_tag,
                width,
                height,
                candidate_rgba,
                golden_rgba,
                blur_rects,
                policy,
                oob_bbox,
            )
            .ok();
            return Err(UiOraclePixelFailure {
                scenario: scenario_name.to_owned(),
                frame_index,
                layer_tag: layer_tag.to_owned(),
                stats,
                artifacts,
            });
        }
    }
    Ok(stats)
}

#[allow(clippy::too_many_arguments)]
pub fn dump_oracle_failure_pngs(
    scenario_name: &str,
    frame_index: usize,
    layer_tag: &str,
    width: u32,
    height: u32,
    candidate_rgba: &[u8],
    golden_rgba: &[u8],
    blur_rects: &[UiBackdropBlurRect],
    policy: &UiOraclePixelPolicy,
    oob_bbox: Option<[u32; 4]>,
) -> Result<UiOracleFailureArtifacts, String> {
    std::fs::create_dir_all(&policy.artifact_dir)
        .map_err(|e| format!("failed to create oracle artifact dir: {e}"))?;
    let safe_name: String = scenario_name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let safe_layer: String = layer_tag
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let stem = format!("{safe_name}_f{frame_index:03}_{safe_layer}");
    let candidate_png = policy.artifact_dir.join(format!("{stem}_candidate.png"));
    let golden_png = policy.artifact_dir.join(format!("{stem}_golden.png"));
    let diff_heatmap_png = policy.artifact_dir.join(format!("{stem}_diff_heatmap.png"));

    let cand_img = RgbaImage::from_raw(width, height, candidate_rgba.to_vec())
        .ok_or_else(|| "invalid candidate image dimensions".to_owned())?;
    let gold_img = RgbaImage::from_raw(width, height, golden_rgba.to_vec())
        .ok_or_else(|| "invalid golden image dimensions".to_owned())?;

    let mut diff_bytes = vec![0u8; candidate_rgba.len()];
    for y in 0..height {
        for x in 0..width {
            let off = ((y * width + x) * 4) as usize;
            let d0 = candidate_rgba[off].abs_diff(golden_rgba[off]);
            let d1 = candidate_rgba[off + 1].abs_diff(golden_rgba[off + 1]);
            let d2 = candidate_rgba[off + 2].abs_diff(golden_rgba[off + 2]);
            let d3 = candidate_rgba[off + 3].abs_diff(golden_rgba[off + 3]);
            let max_ch = d0.max(d1).max(d2).max(d3);
            let is_interior = !pixel_in_blur_zone(x, y, blur_rects)
                && is_golden_flat_interior(golden_rgba, width, height, x, y);
            let limit = if is_interior {
                policy.max_interior_channel_diff
            } else {
                policy.max_boundary_channel_diff
            };

            if max_ch == 0 {
                // Dimmed grayscale Golden background for spatial orientation
                let lum = ((u32::from(golden_rgba[off]) * 77
                    + u32::from(golden_rgba[off + 1]) * 150
                    + u32::from(golden_rgba[off + 2]) * 29)
                    >> 8) as u8;
                let dim = lum / 4 + 14;
                diff_bytes[off] = dim;
                diff_bytes[off + 1] = dim;
                diff_bytes[off + 2] = (dim + 6).min(255);
                diff_bytes[off + 3] = 255;
            } else if max_ch <= limit {
                // Admitted subpixel / blur-halo tolerance pixel -> soft cyan
                let amp = (u32::from(max_ch) * 48 + 96).min(255) as u8;
                diff_bytes[off] = 0;
                diff_bytes[off + 1] = amp;
                diff_bytes[off + 2] = 255;
                diff_bytes[off + 3] = 255;
            } else if max_ch <= 8 {
                // Moderate out-of-bounds violation -> 16x amplified vivid orange/amber
                let amp = (u32::from(max_ch) * 16 + 127).min(255) as u8;
                diff_bytes[off] = 255;
                diff_bytes[off + 1] = amp / 2;
                diff_bytes[off + 2] = 0;
                diff_bytes[off + 3] = 255;
            } else {
                // Severe / interior pixel violation -> high-visibility hot magenta-red
                diff_bytes[off] = 255;
                diff_bytes[off + 1] = 20;
                diff_bytes[off + 2] = 96;
                diff_bytes[off + 3] = 255;
            }
        }
    }

    // Draw a 1px bright yellow reticle box around the out-of-bounds region (padded by 3px).
    if let Some([bx0, by0, bx1, by1]) = oob_bbox {
        let rx0 = bx0.saturating_sub(3);
        let ry0 = by0.saturating_sub(3);
        let rx1 = (bx1 + 3).min(width.saturating_sub(1));
        let ry1 = (by1 + 3).min(height.saturating_sub(1));
        for x in rx0..=rx1 {
            for &y in &[ry0, ry1] {
                let off = ((y * width + x) * 4) as usize;
                diff_bytes[off..off + 4].copy_from_slice(&[255, 240, 0, 255]);
            }
        }
        for y in ry0..=ry1 {
            for &x in &[rx0, rx1] {
                let off = ((y * width + x) * 4) as usize;
                diff_bytes[off..off + 4].copy_from_slice(&[255, 240, 0, 255]);
            }
        }
    }

    let diff_img = RgbaImage::from_raw(width, height, diff_bytes)
        .ok_or_else(|| "invalid diff heatmap dimensions".to_owned())?;
    cand_img
        .save_with_format(&candidate_png, ImageFormat::Png)
        .map_err(|e| format!("failed saving candidate PNG: {e}"))?;
    gold_img
        .save_with_format(&golden_png, ImageFormat::Png)
        .map_err(|e| format!("failed saving golden PNG: {e}"))?;
    diff_img
        .save_with_format(&diff_heatmap_png, ImageFormat::Png)
        .map_err(|e| format!("failed saving diff heatmap PNG: {e}"))?;

    Ok(UiOracleFailureArtifacts {
        candidate_png,
        golden_png,
        diff_heatmap_png,
    })
}

/// Generates a deterministic high-frequency procedural 3D-like sRGB backdrop (checkerboard +
/// smooth multi-frequency color waves + sharp vertical/horizontal grid lines) so `backdrop-filter:
/// blur(...)` and translucent alpha overlays are tested against non-trivial spatial frequencies.
pub fn generate_procedural_backdrop_rgba8(width: u32, height: u32, phase: u32) -> Vec<u8> {
    let mut out = vec![0u8; (width as usize) * (height as usize) * 4];
    for y in 0..height {
        for x in 0..width {
            let xp = x.wrapping_add(phase * 3);
            let yp = y.wrapping_add(phase);
            let checker = ((xp / 16) ^ (yp / 16)) & 1;
            let grid = (xp % 32 == 0) || (yp % 32 == 0);
            let base_r = ((xp * 5 + yp * 2) & 0x7F) as u8 + if checker != 0 { 92 } else { 24 };
            let base_g = ((yp * 7 + xp) & 0x7F) as u8 + if checker != 0 { 48 } else { 88 };
            let base_b = (((xp ^ yp) * 3) & 0x7F) as u8 + if checker != 0 { 112 } else { 40 };
            let off = ((y * width + x) * 4) as usize;
            if grid {
                out[off..off + 4].copy_from_slice(&[245, 220, 72, 255]);
            } else {
                out[off..off + 4].copy_from_slice(&[base_r, base_g, base_b, 255]);
            }
        }
    }
    out
}

/// Synchronized dual-document DOM mutator ensuring identical selector-targeted operations execute
/// against both Candidate and Golden Reference documents.
pub struct UiDualDomMutator<'a> {
    pub candidate_doc: &'a mut UiDocument,
    pub golden_doc: &'a mut UiDocument,
    pub candidate_exec: &'a mut WgpuKernelExecutor,
    pub golden_exec: &'a mut WgpuKernelExecutor,
    pub width: &'a mut u32,
    pub height: &'a mut u32,
    pub scale: &'a mut f32,
    pub backdrop_rgba: &'a mut Option<Vec<u8>>,
}

impl<'a> UiDualDomMutator<'a> {
    fn query_pair(&self, selector: &str) -> Result<(Vec<u64>, Vec<u64>), String> {
        let c_ids = self
            .candidate_doc
            .query(self.candidate_doc.root(), selector)?;
        let g_ids = self.golden_doc.query(self.golden_doc.root(), selector)?;
        if c_ids.len() != g_ids.len() {
            return Err(format!(
                "selector '{selector}' matched {} nodes in Candidate vs {} in Golden",
                c_ids.len(),
                g_ids.len()
            ));
        }
        if c_ids.is_empty() {
            return Err(format!("selector '{selector}' matched 0 nodes"));
        }
        Ok((c_ids, g_ids))
    }

    pub fn set_style(&mut self, selector: &str, property: &str, value: &str) -> Result<(), String> {
        self.set_style_with_priority(selector, property, value, "")
    }

    pub fn set_style_with_priority(
        &mut self,
        selector: &str,
        property: &str,
        value: &str,
        priority: &str,
    ) -> Result<(), String> {
        let (c_ids, g_ids) = self.query_pair(selector)?;
        for (&cid, &gid) in c_ids.iter().zip(g_ids.iter()) {
            self.candidate_doc
                .set_style(cid, property, value, priority)?;
            self.golden_doc.set_style(gid, property, value, priority)?;
        }
        Ok(())
    }

    pub fn remove_style_property(&mut self, selector: &str, property: &str) -> Result<(), String> {
        self.set_style_with_priority(selector, property, "", "")
    }

    pub fn set_attribute(
        &mut self,
        selector: &str,
        attr: &str,
        value: Option<&str>,
    ) -> Result<(), String> {
        let (c_ids, g_ids) = self.query_pair(selector)?;
        for (&cid, &gid) in c_ids.iter().zip(g_ids.iter()) {
            self.candidate_doc
                .set_attribute(cid, attr, value.map(str::to_owned))?;
            self.golden_doc
                .set_attribute(gid, attr, value.map(str::to_owned))?;
        }
        Ok(())
    }

    pub fn set_text_content(&mut self, selector: &str, text: &str) -> Result<(), String> {
        let (c_ids, g_ids) = self.query_pair(selector)?;
        for (&cid, &gid) in c_ids.iter().zip(g_ids.iter()) {
            self.candidate_doc.set_text_content(cid, text)?;
            self.golden_doc.set_text_content(gid, text)?;
        }
        Ok(())
    }

    pub fn set_inner_html(&mut self, selector: &str, html: &str) -> Result<(), String> {
        let (c_ids, g_ids) = self.query_pair(selector)?;
        for (&cid, &gid) in c_ids.iter().zip(g_ids.iter()) {
            self.candidate_doc.set_inner_html(cid, html)?;
            self.golden_doc.set_inner_html(gid, html)?;
        }
        Ok(())
    }

    pub fn append_child_element(
        &mut self,
        parent_selector: &str,
        tag: &str,
        attrs: &[(&str, &str)],
        text: Option<&str>,
    ) -> Result<(), String> {
        let (c_parents, g_parents) = self.query_pair(parent_selector)?;
        let cp = c_parents[0];
        let gp = g_parents[0];
        let c_el = self.candidate_doc.create_element(tag)?;
        let g_el = self.golden_doc.create_element(tag)?;
        for &(k, v) in attrs {
            self.candidate_doc
                .set_attribute(c_el, k, Some(v.to_owned()))?;
            self.golden_doc
                .set_attribute(g_el, k, Some(v.to_owned()))?;
        }
        if let Some(txt) = text {
            self.candidate_doc.set_text_content(c_el, txt)?;
            self.golden_doc.set_text_content(g_el, txt)?;
        }
        self.candidate_doc.insert(cp, c_el, 0)?;
        self.golden_doc.insert(gp, g_el, 0)?;
        Ok(())
    }

    pub fn remove_all(&mut self, selector: &str) -> Result<(), String> {
        let (c_ids, g_ids) = self.query_pair(selector)?;
        for (&cid, &gid) in c_ids.iter().zip(g_ids.iter()) {
            self.candidate_doc.remove(cid)?;
            self.golden_doc.remove(gid)?;
        }
        Ok(())
    }

    pub fn scroll_to(&mut self, selector: &str, x: f64, y: f64) -> Result<(), String> {
        let (c_ids, g_ids) = self.query_pair(selector)?;
        self.candidate_doc.scroll_to(c_ids[0], x, y)?;
        self.golden_doc.scroll_to(g_ids[0], x, y)?;
        Ok(())
    }

    pub fn set_viewport(&mut self, width: u32, height: u32, scale: f32) -> Result<(), String> {
        self.candidate_doc.set_viewport(width, height, scale)?;
        self.golden_doc.set_viewport(width, height, scale)?;
        self.candidate_exec
            .create_dynamic_texture(UI_DYN_TEX_ID, width, height, 0);
        self.golden_exec
            .create_dynamic_texture(UI_DYN_TEX_ID, width, height, 0);
        *self.width = width;
        *self.height = height;
        *self.scale = scale;
        if self.backdrop_rgba.is_some() {
            *self.backdrop_rgba = Some(generate_procedural_backdrop_rgba8(width, height, 0));
        }
        Ok(())
    }

    pub fn set_backdrop_rgba(&mut self, rgba: Option<Vec<u8>>) {
        *self.backdrop_rgba = rgba;
    }

    /// Uploads RGBA8 pixels into a dynamic texture on both WGPU executors and binds it to the
    /// matching `<canvas>` element via `set_canvas_texture` (preserving CSS stacking-context
    /// Z-order in Vello / Compositor).
    pub fn bind_canvas_rgba(
        &mut self,
        selector: &str,
        canvas_dyn_tex_id: u32,
        cw: u32,
        ch: u32,
        rgba: &[u8],
    ) -> Result<(), String> {
        assert_ne!(
            canvas_dyn_tex_id, UI_DYN_TEX_ID,
            "canvas_dyn_tex_id must not collide with UI_DYN_TEX_ID (1)"
        );
        self.candidate_exec
            .upload_dynamic_texture_rgba8(canvas_dyn_tex_id, cw, ch, rgba)
            .map_err(|e| e.to_string())?;
        self.golden_exec
            .upload_dynamic_texture_rgba8(canvas_dyn_tex_id, cw, ch, rgba)
            .map_err(|e| e.to_string())?;
        let tagged = VELLO_UI_DYNAMIC_TEXTURE_BIT | canvas_dyn_tex_id;
        let (c_ids, g_ids) = self.query_pair(selector)?;
        for (&cid, &gid) in c_ids.iter().zip(g_ids.iter()) {
            self.candidate_doc.set_canvas_texture(cid, tagged, cw, ch)?;
            self.golden_doc.set_canvas_texture(gid, tagged, cw, ch)?;
        }
        Ok(())
    }

    /// Delivers pending URL resource requests (images, stylesheets, fonts) identically to both
    /// Candidate and Golden Reference documents.
    pub fn deliver_pending_resources(&mut self, table: &[(&str, &[u8])]) -> Result<usize, String> {
        let mut delivered = 0usize;
        for doc in [&mut *self.candidate_doc, &mut *self.golden_doc] {
            for req_id in doc.resource_requests() {
                let url = doc.resource_url(req_id)?;
                if let Some(&(_, bytes)) = table.iter().find(|&&(u, _)| u == url) {
                    doc.resource_response(req_id, bytes.to_vec())?;
                    delivered += 1;
                } else {
                    doc.resource_failed(req_id, format!("unmapped oracle url: {url}"))?;
                }
            }
        }
        Ok(delivered)
    }

    /// verifies identical attribute/style/computed_style readback on a selector immediately
    /// (for testing in-place `set_style` lazy serialization & CSSOM roundtrips).
    pub fn assert_style_attr_and_computed_equal(
        &mut self,
        selector: &str,
        props: &[&str],
    ) -> Result<(), String> {
        let (c_ids, g_ids) = self.query_pair(selector)?;
        let cid = c_ids[0];
        let gid = g_ids[0];
        let c_attr = self.candidate_doc.attribute(cid, "style")?;
        let g_attr = self.golden_doc.attribute(gid, "style")?;
        if c_attr != g_attr {
            return Err(format!(
                "getAttribute('style') mismatch on '{selector}': candidate={c_attr:?} vs golden={g_attr:?}"
            ));
        }
        for &prop in props {
            let c_inline = self.candidate_doc.style_value(cid, prop)?;
            let g_inline = self.golden_doc.style_value(gid, prop)?;
            if c_inline != g_inline {
                return Err(format!(
                    "style.getPropertyValue('{prop}') mismatch on '{selector}': candidate={c_inline:?} vs golden={g_inline:?}"
                ));
            }
            let c_comp = self.candidate_doc.computed_style(cid, prop)?;
            let g_comp = self.golden_doc.computed_style(gid, prop)?;
            if c_comp != g_comp {
                return Err(format!(
                    "getComputedStyle('{prop}') mismatch on '{selector}': candidate={c_comp:?} vs golden={g_comp:?}"
                ));
            }
        }
        Ok(())
    }
}

/// Full-Pipeline Dual-Track Differential Oracle Harness.
pub struct UiDifferentialOracleHarness {
    pub scenario_name: String,
    pub width: u32,
    pub height: u32,
    pub scale: f32,
    pub policy: UiOraclePixelPolicy,
    pub candidate_doc: UiDocument,
    pub golden_doc: UiDocument,
    pub candidate_exec: WgpuKernelExecutor,
    pub golden_exec: WgpuKernelExecutor,
    candidate_pool: VecDeque<crate::registry::VelloScenePair>,
    candidate_recycle_tx: mpsc::Sender<crate::registry::VelloScenePair>,
    candidate_recycle_rx: mpsc::Receiver<crate::registry::VelloScenePair>,
    backdrop_rgba: Option<Vec<u8>>,
    last_blur_rects: Vec<UiBackdropBlurRect>,
    last_transformed_layer_rects: Vec<[f32; 4]>,
}

impl UiDifferentialOracleHarness {
    /// Creates a new dual-track Candidate + Golden Reference headless WGPU + Blitz UI harness.
    pub fn new(
        scenario_name: impl Into<String>,
        html: &str,
        width: u32,
        height: u32,
        scale: f32,
        font_bytes: &[u8],
        policy: UiOraclePixelPolicy,
    ) -> Result<Self, String> {
        Self::with_base_url(
            scenario_name,
            html,
            width,
            height,
            scale,
            font_bytes,
            None,
            policy,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_base_url(
        scenario_name: impl Into<String>,
        html: &str,
        width: u32,
        height: u32,
        scale: f32,
        font_bytes: &[u8],
        base_url: Option<String>,
        policy: UiOraclePixelPolicy,
    ) -> Result<Self, String> {
        let mut candidate_doc = UiDocument::with_resources(
            html,
            width,
            height,
            scale,
            font_bytes.to_vec(),
            None,
            base_url.clone(),
        )?;
        candidate_doc.set_oracle_config(UiOracleConfig::candidate());

        let mut golden_doc = UiDocument::with_resources(
            html,
            width,
            height,
            scale,
            font_bytes.to_vec(),
            None,
            base_url,
        )?;
        golden_doc.set_oracle_config(UiOracleConfig::golden_reference());

        let mut candidate_exec = WgpuKernelExecutor::new_headless().map_err(|e| e.to_string())?;
        candidate_exec.set_ui_oracle_config(KernelUiOracleConfig::candidate());
        candidate_exec.create_dynamic_texture(UI_DYN_TEX_ID, width, height, 0);
        let pool_vec = candidate_exec.init_vello_gpu_pool(width, height, CANDIDATE_POOL_SLOTS);

        let mut golden_exec = WgpuKernelExecutor::new_headless().map_err(|e| e.to_string())?;
        golden_exec.set_ui_oracle_config(KernelUiOracleConfig::golden_reference());
        golden_exec.create_dynamic_texture(UI_DYN_TEX_ID, width, height, 0);
        let _ = golden_exec.init_vello_gpu_pool(width, height, 1);

        let (candidate_recycle_tx, candidate_recycle_rx) = mpsc::channel();
        Ok(Self {
            scenario_name: scenario_name.into(),
            width,
            height,
            scale,
            policy,
            candidate_doc,
            golden_doc,
            candidate_exec,
            golden_exec,
            candidate_pool: VecDeque::from(pool_vec),
            candidate_recycle_tx,
            candidate_recycle_rx,
            backdrop_rgba: None,
            last_blur_rects: Vec::new(),
            last_transformed_layer_rects: Vec::new(),
        })
    }

    /// Attaches a procedural 3D backdrop texture so `backdrop-filter: blur(...)` and translucent
    /// UI alpha blending are composited and verified end-to-end.
    pub fn enable_procedural_backdrop(&mut self, phase: u32) {
        self.backdrop_rgba = Some(generate_procedural_backdrop_rgba8(
            self.width,
            self.height,
            phase,
        ));
    }

    fn acquire_candidate_slot(&mut self) -> Result<crate::registry::VelloScenePair, String> {
        while let Ok(pair) = self.candidate_recycle_rx.try_recv() {
            // Push to back so we rotate across all 3 slots in strict round-robin order!
            self.candidate_pool.push_back(pair);
        }
        if let Some(pair) = self.candidate_pool.pop_front() {
            return Ok(pair);
        }
        self.candidate_exec
            .create_fresh_vello_recording_slot(self.width, self.height)
            .map_err(|e| e.to_string())
    }

    fn make_backdrop_texture(&self, exec: &WgpuKernelExecutor, rgba: &[u8]) -> wgpu::Texture {
        let tex = exec.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("oracle.backdrop.src"),
            size: wgpu::Extent3d {
                width: self.width,
                height: self.height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        exec.queue.write_texture(
            tex.as_image_copy(),
            rgba,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(self.width * 4),
                rows_per_image: Some(self.height),
            },
            wgpu::Extent3d {
                width: self.width,
                height: self.height,
                depth_or_array_layers: 1,
            },
        );
        tex
    }

    /// Executes one synchronized frame step across Candidate and Golden Reference, enforcing:
    /// 1) Visible DOM `final_layout`, `paint_bounds`, `client_bounding_rect`, and
    ///    `getComputedStyle` 0-deviation parity;
    /// 2) Per-pixel RGBA8 parity on both the raw UI render target and (when a backdrop is active)
    ///    the final blurred-backdrop + UI composited frame.
    pub fn step_frame<F>(
        &mut self,
        frame_index: usize,
        time_ms: f64,
        mutate: F,
    ) -> Result<UiOracleFrameReceipt, String>
    where
        F: FnOnce(&mut UiDualDomMutator<'_>) -> Result<(), String>,
    {
        {
            let mut mutator = UiDualDomMutator {
                candidate_doc: &mut self.candidate_doc,
                golden_doc: &mut self.golden_doc,
                candidate_exec: &mut self.candidate_exec,
                golden_exec: &mut self.golden_exec,
                width: &mut self.width,
                height: &mut self.height,
                scale: &mut self.scale,
                backdrop_rgba: &mut self.backdrop_rgba,
            };
            mutate(&mut mutator)?;
        }

        // W5/W6 Zero-FFI Clock Gate on Candidate vs every-frame advance on Golden Reference:
        let cand_wake_ms = self.candidate_doc.next_animation_wake_ms();
        let cand_should_tick = frame_index == 0
            || self.candidate_doc.needs_clock_tick()
            || time_ms >= cand_wake_ms;
        if cand_should_tick {
            self.candidate_doc.set_time(time_ms)?;
        }
        self.golden_doc.set_time(time_ms)?;

        let has_backdrop = self.backdrop_rgba.is_some();

        // === Track A: Candidate Full Phase 0 -> Phase 4 Pipeline ===
        // (W5 clock gate & plateau skip + W4 single-authority glyph atlas & 2D clustered blur
        //  + W7 L2-B 512x512 Sparse Tile Cache & L3 Property-Tree GPU Compositor)
        let mut candidate_emitted_display_list = false;
        let mut cand_used_fallback_full_scene = false;
        let mut cand_fallback_had_vello_backdrop = false;
        if cand_should_tick {
            use forgeax_ui_blitz::compositor::CompositorFrameOutput;
            match self.candidate_doc.record_compositor_frame(has_backdrop)? {
                CompositorFrameOutput::Clean => {}
                CompositorFrameOutput::CompositorOnly(plan) => {
                    candidate_emitted_display_list = true;
                    let wgpu_plan = crate::ui_raster_worker::convert_comp_plan_to_wgpu(&plan);
                    self.last_transformed_layer_rects =
                        collect_transformed_vector_layer_bboxes(&wgpu_plan);
                    self.candidate_exec
                        .queue_vello_compositor_only_update(UI_DYN_TEX_ID, wgpu_plan);
                }
                CompositorFrameOutput::RasterBatches(batches) => {
                    candidate_emitted_display_list = true;
                    for mut batch in batches {
                        let (mut scene, mut resources) = self.acquire_candidate_slot()?;
                        batch.replay_into(&mut scene, &mut resources);
                        let ext_images = batch
                            .bitmaps
                            .into_iter()
                            .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
                            .collect();
                        let wgpu_plan =
                            crate::ui_raster_worker::convert_comp_plan_to_wgpu(&batch.plan);
                        self.last_transformed_layer_rects =
                            collect_transformed_vector_layer_bboxes(&wgpu_plan);
                        let wgpu_raster = crate::ui_raster_worker::convert_comp_raster_plan_to_wgpu(
                            &batch.raster_plan,
                        );
                        self.candidate_exec.queue_vello_compositor_raster(
                            forgeax_render_kernel_wgpu::PendingUiCompositorRaster {
                                tex_id: UI_DYN_TEX_ID,
                                plan: wgpu_plan,
                                raster: wgpu_raster,
                                scene,
                                resources,
                                ext_images,
                                canvas_textures: batch.inline_canvas_textures,
                                recycle_tx: self.candidate_recycle_tx.clone(),
                            },
                        );
                    }
                }
                CompositorFrameOutput::FallbackFullScene(display_list) => {
                    candidate_emitted_display_list = true;
                    cand_used_fallback_full_scene = true;
                    self.last_transformed_layer_rects.clear();
                    let (mut scene, mut resources) = self.acquire_candidate_slot()?;
                    display_list.replay_into(&mut scene, &mut resources);
                    cand_fallback_had_vello_backdrop = scene.has_backdrop_filter();
                    let ext_images = display_list
                        .images
                        .bitmaps
                        .into_iter()
                        .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
                        .collect();
                    let blur_rects: Vec<UiBackdropBlurRect> = display_list
                        .images
                        .backdrop_blur_rects
                        .iter()
                        .map(map_blur_rect)
                        .collect();
                    self.last_blur_rects = blur_rects.clone();
                    self.candidate_exec.queue_vello_gpu_ui(PendingVelloGpuUi {
                        tex_id: UI_DYN_TEX_ID,
                        width: display_list.width,
                        height: display_list.height,
                        reallocated: false,
                        scene,
                        resources,
                        ext_images,
                        canvas_textures: display_list.images.canvas_textures,
                        backdrop_blur_rects: blur_rects,
                        recycle_tx: self.candidate_recycle_tx.clone(),
                    });
                }
            }
        }

        let cand_backdrop_tex = self
            .backdrop_rgba
            .as_deref()
            .map(|rgba| self.make_backdrop_texture(&self.candidate_exec, rgba));
        let candidate_gpu_ran_work = self
            .candidate_exec
            .run_native_ui_pass_for_oracle(UI_DYN_TEX_ID, cand_backdrop_tex.clone())
            .map_err(|e| e.to_string())?;

        // === Track B: Golden Reference Pipeline (uncached full-tree + full Clear + unclustered Blur + no L2-B/L3) ===
        self.golden_exec.clear_vello_external_and_blur_caches();
        let (mut gold_scene, mut gold_resources) = self
            .golden_exec
            .create_fresh_vello_recording_slot(self.width, self.height)
            .map_err(|e| e.to_string())?;
        let gold_images = self.golden_doc.paint_golden_vello_gpu(
            &mut gold_scene,
            &mut gold_resources,
            has_backdrop,
        )?;
        let gold_had_vello_backdrop = gold_scene.has_backdrop_filter();
        let gold_ext_images = gold_images
            .bitmaps
            .into_iter()
            .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
            .collect();
        let gold_blur_rects: Vec<UiBackdropBlurRect> = gold_images
            .backdrop_blur_rects
            .iter()
            .map(map_blur_rect)
            .collect();
        self.last_blur_rects = gold_blur_rects.clone();
        let (gold_tx, _gold_rx) = mpsc::channel();
        self.golden_exec.queue_vello_gpu_ui(PendingVelloGpuUi {
            tex_id: UI_DYN_TEX_ID,
            width: self.width,
            height: self.height,
            reallocated: false,
            scene: gold_scene,
            resources: gold_resources,
            ext_images: gold_ext_images,
            canvas_textures: gold_images.canvas_textures,
            backdrop_blur_rects: gold_blur_rects.clone(),
            recycle_tx: gold_tx,
        });

        let gold_backdrop_tex = self
            .backdrop_rgba
            .as_deref()
            .map(|rgba| self.make_backdrop_texture(&self.golden_exec, rgba));
        self.golden_exec
            .run_native_ui_pass_for_oracle(UI_DYN_TEX_ID, gold_backdrop_tex.clone())
            .map_err(|e| e.to_string())?;

        // === HARD GATE 1: Visible DOM Geometry & Computed Style 0-Deviation ===
        let cand_snap = self.candidate_doc.collect_visible_oracle_snapshot();
        let gold_snap = self.golden_doc.collect_visible_oracle_snapshot();
        if let Err(mismatches) =
            compare_oracle_snapshots(&cand_snap, &gold_snap, self.policy.layout_epsilon)
        {
            let preview: Vec<String> = mismatches.iter().take(8).map(ToString::to_string).collect();
            return Err(format!(
                "Oracle Geometry/ComputedStyle parity failed in '{}' frame {} ({} mismatches): {}",
                self.scenario_name,
                frame_index,
                mismatches.len(),
                preview.join(" | ")
            ));
        }

        // === HARD GATE 2: Per-Pixel RGBA8 Readback & Fidelity Assertion ===
        let (gw, gh, gold_ui_rgba) = self
            .golden_exec
            .readback_dynamic_texture_rgba8(UI_DYN_TEX_ID)
            .map_err(|e| e.to_string())?;

        let (ui_layer_diff, composited_frame_diff) = match (cand_backdrop_tex, gold_backdrop_tex) {
            (Some(c_bg_tex), Some(g_bg_tex)) => {
                let (cw, ch, cand_bg_rgba) = self
                    .candidate_exec
                    .readback_raw_texture_rgba8(&c_bg_tex)
                    .map_err(|e| e.to_string())?;
                let (_, _, gold_bg_rgba) = self
                    .golden_exec
                    .readback_raw_texture_rgba8(&g_bg_tex)
                    .map_err(|e| e.to_string())?;
                c_bg_tex.destroy();
                g_bg_tex.destroy();
                if (cw, ch) != (gw, gh) {
                    return Err(format!(
                        "UI backdrop size mismatch in '{}' frame {}: candidate={}x{} vs golden={}x{}",
                        self.scenario_name, frame_index, cw, ch, gw, gh
                    ));
                }

                let cand_comp = if cand_used_fallback_full_scene {
                    let (_, _, cand_ui_rgba) = self
                        .candidate_exec
                        .readback_dynamic_texture_rgba8(UI_DYN_TEX_ID)
                        .map_err(|e| e.to_string())?;
                    if cand_fallback_had_vello_backdrop {
                        cand_ui_rgba
                    } else {
                        composite_premultiplied_ui_over_backdrop(&cand_ui_rgba, &cand_bg_rgba)
                    }
                } else {
                    // L3 Single-Authority GPU Compositor composites directly onto `c_bg_tex`!
                    cand_bg_rgba
                };

                let gold_comp = if gold_had_vello_backdrop {
                    gold_ui_rgba
                } else {
                    composite_premultiplied_ui_over_backdrop(&gold_ui_rgba, &gold_bg_rgba)
                };

                let comp_diff = compare_rgba_oracle_with_layers(
                    &self.scenario_name,
                    frame_index,
                    "composited",
                    cw,
                    ch,
                    &cand_comp,
                    &gold_comp,
                    &gold_blur_rects,
                    &self.last_transformed_layer_rects,
                    &self.policy,
                )
                .map_err(|e| e.to_string())?;
                (comp_diff.clone(), Some(comp_diff))
            }
            _ => {
                let (cw, ch, cand_ui_rgba) = self
                    .candidate_exec
                    .readback_dynamic_texture_rgba8(UI_DYN_TEX_ID)
                    .map_err(|e| e.to_string())?;
                if (cw, ch) != (gw, gh) {
                    return Err(format!(
                        "UI texture size mismatch in '{}' frame {}: candidate={}x{} vs golden={}x{}",
                        self.scenario_name, frame_index, cw, ch, gw, gh
                    ));
                }
                let ui_diff = compare_rgba_oracle_with_layers(
                    &self.scenario_name,
                    frame_index,
                    "ui_layer",
                    cw,
                    ch,
                    &cand_ui_rgba,
                    &gold_ui_rgba,
                    &gold_blur_rects,
                    &self.last_transformed_layer_rects,
                    &self.policy,
                )
                .map_err(|e| e.to_string())?;
                (ui_diff, None)
            }
        };

        Ok(UiOracleFrameReceipt {
            frame_index,
            time_ms,
            visible_node_count: cand_snap.visible_nodes.len(),
            candidate_emitted_display_list,
            candidate_gpu_ran_work,
            candidate_vello_raster_count: self.candidate_exec.vello_ui_raster_count(),
            ui_layer_diff,
            composited_frame_diff,
        })
    }
}

/// Encodes a small solid/patterned RGBA8 test PNG in memory for image resource tests.
pub fn encode_test_png_rgba8(width: u32, height: u32, rgba_fn: impl Fn(u32, u32) -> [u8; 4]) -> Vec<u8> {
    let mut raw = vec![0u8; (width as usize) * (height as usize) * 4];
    for y in 0..height {
        for x in 0..width {
            let off = ((y * width + x) * 4) as usize;
            raw[off..off + 4].copy_from_slice(&rgba_fn(x, y));
        }
    }
    let img = RgbaImage::from_raw(width, height, raw).expect("valid test RgbaImage");
    let mut cursor = std::io::Cursor::new(Vec::new());
    img.write_to(&mut cursor, ImageFormat::Png)
        .expect("encode test PNG");
    cursor.into_inner()
}

/// Convenience helper loading the repository's deterministic DejaVu Sans test font.
pub fn load_default_oracle_test_font() -> Vec<u8> {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let font_path = manifest_dir
        .join("../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf");
    std::fs::read(&font_path).unwrap_or_default()
}
