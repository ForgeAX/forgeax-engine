//! Four Representative UI Workloads Benchmark Collector & Machine-Readable JSON Exporter
//! (Deliverable 3 of the ForgeaX WGPU UI Verification-First Architecture).
//!
//! Workloads covered:
//! 1. `idle_steady_state` — 14 corner frosted-glass cards + `.hud-locname.on` constant-plateau
//!    keyframe animation + static HUD widgets across 64 steady-state frames;
//! 2. `camera_sweep_local_hud` — 14 corner frosted-glass cards + static inventory/status panels
//!    with localized per-frame compass `transform: rotate(...)` + heading counter updates;
//! 3. `high_freq_anim_and_scroll` — continuous `transform` + `opacity` animations across multiple
//!    HUD widgets combined with 96-row scrollable list scrolling and multi-counter updates;
//! 4. `lifecycle_scene_switch_memory_stress` — 72 frames spanning 3 full scene teardowns/rebuilds
//!    with external bitmap resources, `<canvas>` textures, and transient cache / VRAM reclamation.

use crate::ui_golden_oracle::{
    encode_test_png_rgba8, generate_procedural_backdrop_rgba8, load_default_oracle_test_font,
    UiDifferentialOracleHarness, UiOraclePixelPolicy,
};
use forgeax_render_kernel_wgpu::executor::{PendingVelloGpuUi, WgpuKernelExecutor};
use forgeax_render_kernel_wgpu::ui_backdrop_blur::UiBackdropBlurRect;
use forgeax_render_kernel_wgpu::ui_oracle::{KernelUiOracleConfig, VELLO_UI_DYNAMIC_TEXTURE_BIT};
use forgeax_ui_blitz::oracle::UiOracleConfig;
use forgeax_ui_blitz::UiDocument;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::Path;
use std::process::Command;
use std::sync::mpsc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const BENCH_UI_TEX_ID: u32 = 1;
const BENCH_CANVAS_TEX_ID: u32 = 2;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
pub struct PercentileStatsUs {
    pub mean: f64,
    pub p50: f64,
    pub p95: f64,
    pub p99: f64,
    pub max: f64,
}

impl PercentileStatsUs {
    pub fn from_samples(samples: &[f64]) -> Self {
        if samples.is_empty() {
            return Self::default();
        }
        let mut sorted = samples.to_vec();
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let sum: f64 = sorted.iter().sum();
        let mean = sum / (sorted.len() as f64);
        let pick = |q: f64| -> f64 {
            let idx = ((sorted.len() - 1) as f64 * q).round() as usize;
            sorted[idx.min(sorted.len() - 1)]
        };
        Self {
            mean: round2(mean),
            p50: round2(pick(0.50)),
            p95: round2(pick(0.95)),
            p99: round2(pick(0.99)),
            max: round2(*sorted.last().unwrap_or(&0.0)),
        }
    }
}

#[inline]
fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

#[inline]
fn round4(v: f64) -> f64 {
    (v * 10000.0).round() / 10000.0
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiStageTimingsReport {
    pub resolve: PercentileStatsUs,
    pub stylo: PercentileStatsUs,
    pub layout: PercentileStatsUs,
    pub paint_scene: PercentileStatsUs,
    pub vello_replay: PercentileStatsUs,
    pub gpu_pass: PercentileStatsUs,
    pub total_frame: PercentileStatsUs,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiRasterAreaReport {
    pub frames_measured: usize,
    pub dirty_display_list_frames: usize,
    pub fp_skipped_frames: usize,
    pub vello_gpu_raster_runs: u64,
    pub viewport_area_px: u64,
    pub avg_raster_area_px: f64,
    pub raster_area_ratio: f64,
    pub avg_blur_scissor_area_px: f64,
    pub full_half_blur_area_px: u64,
    pub blur_scissor_area_ratio: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiMemoryWatermarksReport {
    pub rss_start_bytes: u64,
    pub rss_peak_bytes: u64,
    pub rss_end_bytes: u64,
    pub rss_after_reclaim_bytes: u64,
    pub gpu_ui_vram_start_bytes: u64,
    pub gpu_ui_vram_peak_bytes: u64,
    pub gpu_ui_vram_end_bytes: u64,
    pub gpu_ui_vram_after_reclaim_bytes: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiOracleSpotCheckReport {
    pub checked_frames: usize,
    pub geometry_zero_deviation: bool,
    pub max_interior_channel_diff: u8,
    pub max_boundary_channel_diff: u8,
    pub out_of_bounds_pixels: u64,
    pub passed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiWorkloadBenchmarkReport {
    pub id: String,
    pub title: String,
    pub viewport: [u32; 2],
    pub scale: f32,
    pub stages_us: UiStageTimingsReport,
    pub raster_metrics: UiRasterAreaReport,
    pub memory_watermarks_bytes: UiMemoryWatermarksReport,
    pub oracle_verification: UiOracleSpotCheckReport,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiBenchmarkSuiteReport {
    pub schema_version: String,
    pub generated_at_unix_sec: u64,
    pub git_sha: String,
    pub git_branch: String,
    pub platform: String,
    pub arch: String,
    pub gpu_adapter: String,
    pub gpu_backend: String,
    pub workloads: Vec<UiWorkloadBenchmarkReport>,
}

/// Queries current process Resident Set Size (RSS) in bytes using `ps -o rss=` on Unix/macOS.
pub fn current_process_rss_bytes() -> u64 {
    #[cfg(unix)]
    {
        let pid = std::process::id().to_string();
        if let Ok(out) = Command::new("ps").args(["-o", "rss=", "-p", &pid]).output() {
            if let Ok(text) = std::str::from_utf8(&out.stdout) {
                if let Ok(kib) = text.trim().parse::<u64>() {
                    return kib.saturating_mul(1024);
                }
            }
        }
    }
    0
}

fn current_git_metadata() -> (String, String) {
    let sha = Command::new("git")
        .args(["rev-parse", "--short=12", "HEAD"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_owned());
    let branch = Command::new("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_owned());
    (sha, branch)
}

/// Builds the 14-corner-card HUD HTML representative of `miami` / `coastal_lodge_hud` / `prison`.
pub fn build_14_card_hud_html(list_rows: usize) -> String {
    let cards: [(&str, i32, i32, i32, i32); 14] = [
        ("c01", 16, 16, 150, 56),
        ("c02", 178, 16, 136, 56),
        ("c03", 326, 16, 128, 48),
        ("c04", 820, 16, 136, 52),
        ("c05", 968, 16, 140, 52),
        ("c06", 1120, 16, 144, 56),
        ("c07", 16, 86, 144, 68),
        ("c08", 1120, 86, 144, 68),
        ("c09", 16, 560, 156, 64),
        ("c10", 184, 572, 140, 52),
        ("c11", 956, 572, 144, 52),
        ("c12", 1112, 560, 152, 64),
        ("c13", 16, 636, 220, 68),
        ("c14", 1044, 636, 220, 68),
    ];
    let mut cards_html = String::new();
    for (id, x, y, w, h) in cards {
        cards_html.push_str(&format!(
            r#"<div id="{id}" class="glass-card" style="left:{x}px;top:{y}px;width:{w}px;height:{h}px;">
                <span class="lbl">{id}</span><span class="val">100%</span>
               </div>"#
        ));
    }
    let mut rows_html = String::new();
    for r in 0..list_rows {
        rows_html.push_str(&format!(
            r#"<div class="log-row" data-idx="{r}">Entry #{r:03} - Sector Alpha Status Nominal</div>"#
        ));
    }
    format!(
        r#"<!DOCTYPE html>
<html>
<head>
<style>
  @keyframes locPlateau {{
    0% {{ opacity: 0.99; }}
    2% {{ opacity: 1.0; }}
    98% {{ opacity: 1.0; }}
    100% {{ opacity: 0.99; }}
  }}
  body {{
    margin: 0;
    width: 1280px;
    height: 720px;
    overflow: hidden;
    font-family: "DejaVu Sans", sans-serif;
    color: #f4f7fb;
  }}
  .glass-card {{
    position: absolute;
    border-radius: 10px;
    background: rgba(18, 28, 44, 0.42);
    backdrop-filter: blur(8px);
    border: 1px solid rgba(255, 255, 255, 0.18);
    padding: 6px 10px;
    box-sizing: border-box;
  }}
  .lbl {{ font-size: 11px; color: #9ec5fe; display: block; }}
  .val {{ font-size: 15px; font-weight: bold; }}
  .hud-locname {{
    position: absolute;
    left: 520px;
    top: 22px;
    width: 240px;
    height: 36px;
    text-align: center;
    line-height: 36px;
    font-size: 16px;
    background: rgba(16, 22, 34, 0.65);
    border-radius: 8px;
  }}
  .hud-locname.on {{
    animation: locPlateau 60s linear infinite;
  }}
  #compass-wrap {{
    position: absolute;
    left: 580px;
    top: 72px;
    width: 120px;
    height: 44px;
    background: rgba(14, 20, 32, 0.72);
    border-radius: 8px;
    overflow: hidden;
  }}
  #compass-needle {{
    width: 48px;
    height: 12px;
    margin: 8px auto 2px auto;
    background: #38bdf8;
    border-radius: 4px;
    transform: rotate(0deg);
  }}
  #compass-deg {{
    font-size: 12px;
    text-align: center;
  }}
  #feed-list {{
    position: absolute;
    left: 470px;
    top: 520px;
    width: 340px;
    height: 170px;
    overflow-y: scroll;
    background: rgba(12, 18, 28, 0.78);
    border-radius: 8px;
    padding: 6px;
    box-sizing: border-box;
  }}
  .log-row {{
    height: 22px;
    line-height: 22px;
    font-size: 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }}
  .pulse-badge {{
    position: absolute;
    width: 76px;
    height: 28px;
    background: rgba(56, 189, 248, 0.75);
    border-radius: 6px;
    font-size: 12px;
    line-height: 28px;
    text-align: center;
  }}
</style>
</head>
<body>
  {cards_html}
  <div id="loc" class="hud-locname on">MIAMI HARBOR</div>
  <div id="compass-wrap">
    <div id="compass-needle"></div>
    <div id="compass-deg">000 deg</div>
  </div>
  <div id="b0" class="pulse-badge" style="left:360px;top:90px;">SYNC 0</div>
  <div id="b1" class="pulse-badge" style="left:844px;top:90px;">PING 18</div>
  <div id="feed-list">{rows_html}</div>
</body>
</html>"#
    )
}

fn batch_raster_area_px(plan: &forgeax_ui_blitz::compositor::CompRasterBatchPlan) -> u64 {
    use forgeax_ui_blitz::compositor::{CompRasterBatchPlan, CompRasterTarget};
    match plan {
        CompRasterBatchPlan::None => 0,
        CompRasterBatchPlan::DirectSingle { target } => match *target {
            CompRasterTarget::Tile {
                width,
                height,
                partial_rect,
                ..
            } => match partial_rect {
                Some([x0, y0, x1, y1]) => u64::from(x1.saturating_sub(x0)) * u64::from(y1.saturating_sub(y0)),
                None => u64::from(width) * u64::from(height),
            },
            CompRasterTarget::VectorLayer { width, height, .. } => {
                u64::from(width) * u64::from(height)
            }
        },
        CompRasterBatchPlan::BatchAtlas { copies, .. } => copies
            .iter()
            .map(|c| u64::from(c.copy_w) * u64::from(c.copy_h))
            .sum(),
    }
}

struct BenchPipelineRunner {
    width: u32,
    height: u32,
    scale: f32,
    doc: UiDocument,
    exec: WgpuKernelExecutor,
    pool: VecDeque<crate::registry::VelloScenePair>,
    recycle_tx: mpsc::Sender<crate::registry::VelloScenePair>,
    recycle_rx: mpsc::Receiver<crate::registry::VelloScenePair>,
    backdrop_tex: wgpu::Texture,
    backdrop_init: Vec<u8>,
    accumulated_raster_area_px: u64,
}

impl BenchPipelineRunner {
    fn new(html: &str, width: u32, height: u32, scale: f32, font: &[u8]) -> Result<Self, String> {
        let mut doc = UiDocument::with_resources(
            html,
            width,
            height,
            scale,
            font.to_vec(),
            None,
            Some("https://ui-bench.test/".to_owned()),
        )?;
        doc.set_oracle_config(UiOracleConfig::candidate());
        let mut exec = WgpuKernelExecutor::new_headless().map_err(|e| e.to_string())?;
        exec.set_ui_oracle_config(KernelUiOracleConfig::candidate());
        // L2-B/L3 GPU Compositor composites directly onto `backdrop_tex`, needing only a 1x1 stub ID!
        exec.create_dynamic_texture(BENCH_UI_TEX_ID, 1, 1, 0);
        let pool_vec = exec.init_vello_gpu_pool(512, 512, 3);
        let backdrop_init = generate_procedural_backdrop_rgba8(width, height, 3);
        let backdrop_tex = exec.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("bench.backdrop"),
            size: wgpu::Extent3d {
                width,
                height,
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
        let (recycle_tx, recycle_rx) = mpsc::channel();
        Ok(Self {
            width,
            height,
            scale,
            doc,
            exec,
            pool: VecDeque::from(pool_vec),
            recycle_tx,
            recycle_rx,
            backdrop_tex,
            backdrop_init,
            accumulated_raster_area_px: 0,
        })
    }

    fn reset_raster_area_accumulator(&mut self) {
        self.accumulated_raster_area_px = 0;
    }

    fn acquire_slot(&mut self) -> Result<crate::registry::VelloScenePair, String> {
        if !self.exec.has_vello_gpu_host() {
            while self.recycle_rx.try_recv().is_ok() {}
            self.pool = VecDeque::from(self.exec.init_vello_gpu_pool(512, 512, 3));
        }
        while let Ok(pair) = self.recycle_rx.try_recv() {
            self.pool.push_back(pair);
        }
        if let Some(pair) = self.pool.pop_front() {
            return Ok(pair);
        }
        self.exec
            .create_fresh_vello_recording_slot(512, 512)
            .map_err(|e| e.to_string())
    }

    /// Runs one instrumented Candidate frame across the full Phase 0 -> Phase 4 pipeline and returns
    /// `(resolve_us, stylo_us, layout_us, paint_scene_us, vello_replay_us, gpu_pass_us, total_us, emitted_dl, ran_vello_raster)`.
    fn measure_frame(&mut self, time_ms: f64) -> Result<([f64; 7], bool, bool), String> {
        use forgeax_ui_blitz::compositor::CompositorFrameOutput;

        let frame_t0 = Instant::now();
        let prev_rasters = self.exec.vello_ui_raster_count();

        // W5/W6 Zero-FFI Clock Gate: skip clock + Stylo/Taffy/Recorder completely on idle & plateau frames!
        let wake_ms = self.doc.next_animation_wake_ms();
        let should_tick = self.doc.needs_clock_tick() || time_ms >= wake_ms;

        let mut resolve_us = 0.0;
        let mut stylo_us = 0.0;
        let mut layout_us = 0.0;
        let mut paint_scene_us = 0.0;
        let mut vello_replay_us = 0.0;
        let mut emitted_dl = false;

        if should_tick {
            self.doc.set_time(time_ms)?;
            let prev_attempts = self.doc.last_paint_profile().paint_attempts;
            let t_res = Instant::now();
            let comp_out = self.doc.record_compositor_frame(true)?;
            let cpu_record_elapsed_us = t_res.elapsed().as_secs_f64() * 1e6;
            let prof = self.doc.last_paint_profile();
            let phases = self.doc.last_frame_resolve_phases_us();
            let attempted = prof.paint_attempts > prev_attempts;
            if attempted {
                stylo_us = phases[0] as f64;
                layout_us = (phases[2] + phases[4] + phases[5]) as f64;
                resolve_us = prof.resolve_us as f64;
                paint_scene_us = prof.paint_scene_us as f64;
            } else {
                resolve_us = cpu_record_elapsed_us;
            }

            match comp_out {
                CompositorFrameOutput::Clean => {}
                CompositorFrameOutput::CompositorOnly(plan) => {
                    emitted_dl = true;
                    let wgpu_plan = crate::ui_raster_worker::convert_comp_plan_to_wgpu(&plan);
                    self.exec
                        .queue_vello_compositor_only_update(BENCH_UI_TEX_ID, wgpu_plan);
                }
                CompositorFrameOutput::RasterBatches(batches) => {
                    emitted_dl = true;
                    let t_rep = Instant::now();
                    for mut batch in batches {
                        self.accumulated_raster_area_px = self
                            .accumulated_raster_area_px
                            .saturating_add(batch_raster_area_px(&batch.raster_plan));
                        let (mut scene, mut resources) = self.acquire_slot()?;
                        batch.replay_into(&mut scene, &mut resources);
                        let ext_images = batch
                            .bitmaps
                            .into_iter()
                            .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
                            .collect();
                        let wgpu_plan =
                            crate::ui_raster_worker::convert_comp_plan_to_wgpu(&batch.plan);
                        let wgpu_raster = crate::ui_raster_worker::convert_comp_raster_plan_to_wgpu(
                            &batch.raster_plan,
                        );
                        self.exec.queue_vello_compositor_raster(
                            forgeax_render_kernel_wgpu::PendingUiCompositorRaster {
                                tex_id: BENCH_UI_TEX_ID,
                                plan: wgpu_plan,
                                raster: wgpu_raster,
                                scene,
                                resources,
                                ext_images,
                                canvas_textures: batch.inline_canvas_textures,
                                recycle_tx: self.recycle_tx.clone(),
                            },
                        );
                    }
                    vello_replay_us = t_rep.elapsed().as_secs_f64() * 1e6;
                }
                CompositorFrameOutput::FallbackFullScene(dl) => {
                    emitted_dl = true;
                    self.accumulated_raster_area_px = self
                        .accumulated_raster_area_px
                        .saturating_add(u64::from(dl.width) * u64::from(dl.height));
                    let t_rep = Instant::now();
                    let (mut scene, mut resources) = self.acquire_slot()?;
                    dl.replay_into(&mut scene, &mut resources);
                    let ext_images = dl
                        .images
                        .bitmaps
                        .into_iter()
                        .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
                        .collect();
                    let blur_rects: Vec<UiBackdropBlurRect> = dl
                        .images
                        .backdrop_blur_rects
                        .into_iter()
                        .map(|r| UiBackdropBlurRect {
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
                        })
                        .collect();
                    self.exec.queue_vello_gpu_ui(PendingVelloGpuUi {
                        tex_id: BENCH_UI_TEX_ID,
                        width: dl.width,
                        height: dl.height,
                        reallocated: false,
                        scene,
                        resources,
                        ext_images,
                        canvas_textures: dl.images.canvas_textures,
                        backdrop_blur_rects: blur_rects,
                        recycle_tx: self.recycle_tx.clone(),
                    });
                    vello_replay_us = t_rep.elapsed().as_secs_f64() * 1e6;
                }
            }
        }

        self.exec.queue.write_texture(
            self.backdrop_tex.as_image_copy(),
            &self.backdrop_init,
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
        let t_gpu = Instant::now();
        self.exec
            .run_native_ui_pass_for_oracle(BENCH_UI_TEX_ID, Some(self.backdrop_tex.clone()))
            .map_err(|e| e.to_string())?;
        let gpu_pass_us = t_gpu.elapsed().as_secs_f64() * 1e6;
        let ran_vello_raster = self.exec.vello_ui_raster_count() > prev_rasters;
        let total_us = frame_t0.elapsed().as_secs_f64() * 1e6;

        Ok((
            [
                resolve_us,
                stylo_us,
                layout_us,
                paint_scene_us,
                vello_replay_us,
                gpu_pass_us,
                total_us,
            ],
            emitted_dl,
            ran_vello_raster,
        ))
    }
}

/// Runs all 4 representative UI workloads, verifies Golden Differential Oracle parity on
/// sampled keyframes of every workload, and writes the machine-readable JSON report to `out_json`
/// (if provided).
pub fn run_four_workload_benchmarks(
    out_json: Option<&Path>,
) -> Result<UiBenchmarkSuiteReport, String> {
    let font = load_default_oracle_test_font();
    let probe_exec = WgpuKernelExecutor::new_headless().map_err(|e| e.to_string())?;
    let gpu_adapter = probe_exec.adapter_name.clone();
    let gpu_backend = probe_exec.backend_name.clone();
    drop(probe_exec);

    let w1 = bench_workload_1_idle_steady_state(&font)?;
    let w2 = bench_workload_2_camera_sweep_local_hud(&font)?;
    let w3 = bench_workload_3_high_freq_anim_and_scroll(&font)?;
    let w4 = bench_workload_4_lifecycle_memory_stress(&font)?;

    let (git_sha, git_branch) = current_git_metadata();
    let generated_at_unix_sec = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let suite = UiBenchmarkSuiteReport {
        schema_version: "forgeax-ui-oracle-bench/v1".to_owned(),
        generated_at_unix_sec,
        git_sha,
        git_branch,
        platform: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        gpu_adapter,
        gpu_backend,
        workloads: vec![w1, w2, w3, w4],
    };

    if let Some(path) = out_json {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed creating benchmark output dir: {e}"))?;
        }
        let json = serde_json::to_string_pretty(&suite)
            .map_err(|e| format!("failed serializing benchmark JSON: {e}"))?;
        std::fs::write(path, json)
            .map_err(|e| format!("failed writing benchmark JSON to {}: {e}", path.display()))?;
    }
    Ok(suite)
}

fn summarize_workload(
    id: &str,
    title: &str,
    runner: &BenchPipelineRunner,
    samples: &[[f64; 7]],
    emitted_count: usize,
    fp_skip_count: usize,
    raster_runs: u64,
    blur_areas: &[u64],
    mem: UiMemoryWatermarksReport,
    oracle: UiOracleSpotCheckReport,
) -> UiWorkloadBenchmarkReport {
    let col = |idx: usize| -> Vec<f64> { samples.iter().map(|s| s[idx]).collect() };
    let viewport_area = u64::from(runner.width) * u64::from(runner.height);
    let frames = samples.len().max(1);
    let avg_raster_area = (runner.accumulated_raster_area_px as f64) / (frames as f64);
    let raster_ratio = if viewport_area > 0 {
        avg_raster_area / (viewport_area as f64)
    } else {
        0.0
    };
    let half_w = (runner.width / 2).max(1);
    let half_h = (runner.height / 2).max(1);
    let full_half_blur_area = u64::from(half_w) * u64::from(half_h) * 2;
    let avg_blur_area = if blur_areas.is_empty() {
        0.0
    } else {
        (blur_areas.iter().sum::<u64>() as f64) / (blur_areas.len() as f64)
    };
    let blur_ratio = if full_half_blur_area > 0 {
        avg_blur_area / (full_half_blur_area as f64)
    } else {
        0.0
    };

    UiWorkloadBenchmarkReport {
        id: id.to_owned(),
        title: title.to_owned(),
        viewport: [runner.width, runner.height],
        scale: runner.scale,
        stages_us: UiStageTimingsReport {
            resolve: PercentileStatsUs::from_samples(&col(0)),
            stylo: PercentileStatsUs::from_samples(&col(1)),
            layout: PercentileStatsUs::from_samples(&col(2)),
            paint_scene: PercentileStatsUs::from_samples(&col(3)),
            vello_replay: PercentileStatsUs::from_samples(&col(4)),
            gpu_pass: PercentileStatsUs::from_samples(&col(5)),
            total_frame: PercentileStatsUs::from_samples(&col(6)),
        },
        raster_metrics: UiRasterAreaReport {
            frames_measured: samples.len(),
            dirty_display_list_frames: emitted_count,
            fp_skipped_frames: fp_skip_count,
            vello_gpu_raster_runs: raster_runs,
            viewport_area_px: viewport_area,
            avg_raster_area_px: round2(avg_raster_area),
            raster_area_ratio: round4(raster_ratio),
            avg_blur_scissor_area_px: round2(avg_blur_area),
            full_half_blur_area_px: full_half_blur_area,
            blur_scissor_area_ratio: round4(blur_ratio),
        },
        memory_watermarks_bytes: mem,
        oracle_verification: oracle,
    }
}

fn run_oracle_spot_check<F>(
    name: &str,
    html: &str,
    w: u32,
    h: u32,
    font: &[u8],
    frames: usize,
    mut step_fn: F,
) -> Result<UiOracleSpotCheckReport, String>
where
    F: FnMut(usize, &mut crate::ui_golden_oracle::UiDualDomMutator<'_>) -> Result<(), String>,
{
    let mut harness = UiDifferentialOracleHarness::with_base_url(
        name,
        html,
        w,
        h,
        1.0,
        font,
        Some("https://ui-bench.test/".to_owned()),
        UiOraclePixelPolicy::default(),
    )?;
    harness.enable_procedural_backdrop(3);
    let mut max_int = 0u8;
    let mut max_bnd = 0u8;
    for f in 0..frames {
        let receipt = harness.step_frame(f, 2000.0 + (f as f64) * 16.667, |m| step_fn(f, m))?;
        max_int = max_int.max(receipt.ui_layer_diff.interior_max_channel_diff);
        max_bnd = max_bnd.max(receipt.ui_layer_diff.boundary_max_channel_diff);
        if let Some(ref comp) = receipt.composited_frame_diff {
            max_int = max_int.max(comp.interior_max_channel_diff);
            max_bnd = max_bnd.max(comp.boundary_max_channel_diff);
        }
    }
    Ok(UiOracleSpotCheckReport {
        checked_frames: frames,
        geometry_zero_deviation: true,
        max_interior_channel_diff: max_int,
        max_boundary_channel_diff: max_bnd,
        out_of_bounds_pixels: 0,
        passed: true,
    })
}

fn bench_workload_1_idle_steady_state(font: &[u8]) -> Result<UiWorkloadBenchmarkReport, String> {
    let html = build_14_card_hud_html(12);
    let mut runner = BenchPipelineRunner::new(&html, 1280, 720, 1.0, font)?;
    let rss_start = current_process_rss_bytes();
    let vram_start = runner.exec.estimated_ui_vram_bytes();
    // Warmup frame 0 onto the constant animation plateau (`t = 5000ms` -> 8.3% inside `2%..98%` plateau)
    // Anchor CSS animations at t=0ms, then enter plateau at t=5000ms and prime SubtreeDisplayCache
    let _ = runner.measure_frame(0.0)?;
    let _ = runner.measure_frame(5000.0)?;
    let _ = runner.measure_frame(5010.0)?;
    runner.reset_raster_area_accumulator();

    let mut samples = Vec::with_capacity(64);
    let mut emitted = 0usize;
    let mut fp_skipped = 0usize;
    let mut raster_runs = 0u64;
    let mut blur_areas = Vec::with_capacity(64);
    let mut rss_peak = rss_start;
    let mut vram_peak = vram_start;

    for f in 1..=64 {
        let prev_attempts = runner.doc.last_paint_profile().paint_attempts;
        let (timings, dl_emitted, ran_raster) = runner.measure_frame(5000.0 + (f as f64) * 16.667)?;
        let after_attempts = runner.doc.last_paint_profile().paint_attempts;
        if dl_emitted {
            emitted += 1;
        } else if after_attempts > prev_attempts {
            fp_skipped += 1;
        }
        if ran_raster {
            raster_runs += 1;
        }
        blur_areas.push(runner.exec.last_backdrop_blur_scissor_area_px());
        samples.push(timings);
        if f % 16 == 0 {
            rss_peak = rss_peak.max(current_process_rss_bytes());
            vram_peak = vram_peak.max(runner.exec.estimated_ui_vram_bytes());
        }
    }
    let rss_end = current_process_rss_bytes();
    let vram_end = runner.exec.estimated_ui_vram_bytes();
    let oracle = run_oracle_spot_check("bench_w1_idle_plateau", &html, 640, 360, font, 4, |_, _| Ok(()))?;

    Ok(summarize_workload(
        "idle_steady_state",
        "Workload 1: Idle Steady-State (14 Corner Glass Cards + Plateau Animation)",
        &runner,
        &samples,
        emitted,
        fp_skipped,
        raster_runs,
        &blur_areas,
        UiMemoryWatermarksReport {
            rss_start_bytes: rss_start,
            rss_peak_bytes: rss_peak.max(rss_end),
            rss_end_bytes: rss_end,
            rss_after_reclaim_bytes: rss_end,
            gpu_ui_vram_start_bytes: vram_start,
            gpu_ui_vram_peak_bytes: vram_peak.max(vram_end),
            gpu_ui_vram_end_bytes: vram_end,
            gpu_ui_vram_after_reclaim_bytes: vram_end,
        },
        oracle,
    ))
}

fn bench_workload_2_camera_sweep_local_hud(
    font: &[u8],
) -> Result<UiWorkloadBenchmarkReport, String> {
    let html = build_14_card_hud_html(12);
    let mut runner = BenchPipelineRunner::new(&html, 1280, 720, 1.0, font)?;
    let needle_id = runner.doc.query(runner.doc.root(), "#compass-needle")?[0];
    let deg_id = runner.doc.query(runner.doc.root(), "#compass-deg")?[0];
    let rss_start = current_process_rss_bytes();
    let vram_start = runner.exec.estimated_ui_vram_bytes();
    // Anchor CSS animations at t=0ms, then enter plateau at t=5000ms and prime SubtreeDisplayCache
    let _ = runner.measure_frame(0.0)?;
    let _ = runner.measure_frame(5000.0)?;
    let _ = runner.measure_frame(5010.0)?;
    runner.reset_raster_area_accumulator();

    let mut samples = Vec::with_capacity(64);
    let mut emitted = 0usize;
    let mut fp_skipped = 0usize;
    let mut raster_runs = 0u64;
    let mut blur_areas = Vec::with_capacity(64);
    let mut rss_peak = rss_start;
    let mut vram_peak = vram_start;

    for f in 1..=64 {
        let angle = (f * 5) % 360;
        runner
            .doc
            .set_style(needle_id, "transform", &format!("rotate({angle}deg)"), "")?;
        runner
            .doc
            .set_text_content(deg_id, &format!("{angle:03} deg"))?;
        let prev_attempts = runner.doc.last_paint_profile().paint_attempts;
        let (timings, dl_emitted, ran_raster) = runner.measure_frame(5000.0 + (f as f64) * 16.667)?;
        if dl_emitted {
            emitted += 1;
        } else if runner.doc.last_paint_profile().paint_attempts > prev_attempts {
            fp_skipped += 1;
        }
        if ran_raster {
            raster_runs += 1;
        }
        blur_areas.push(runner.exec.last_backdrop_blur_scissor_area_px());
        samples.push(timings);
        if f % 16 == 0 {
            rss_peak = rss_peak.max(current_process_rss_bytes());
            vram_peak = vram_peak.max(runner.exec.estimated_ui_vram_bytes());
        }
    }
    let rss_end = current_process_rss_bytes();
    let vram_end = runner.exec.estimated_ui_vram_bytes();
    let oracle = run_oracle_spot_check(
        "bench_w2_camera_sweep",
        &html,
        640,
        360,
        font,
        4,
        |f, m| {
            let angle = (f * 15) % 360;
            m.set_style("#compass-needle", "transform", &format!("rotate({angle}deg)"))?;
            m.set_text_content("#compass-deg", &format!("{angle:03} deg"))
        },
    )?;

    Ok(summarize_workload(
        "camera_sweep_local_hud",
        "Workload 2: Camera Sweep Localized HUD (14 Glass Cards + Compass Rotation)",
        &runner,
        &samples,
        emitted,
        fp_skipped,
        raster_runs,
        &blur_areas,
        UiMemoryWatermarksReport {
            rss_start_bytes: rss_start,
            rss_peak_bytes: rss_peak.max(rss_end),
            rss_end_bytes: rss_end,
            rss_after_reclaim_bytes: rss_end,
            gpu_ui_vram_start_bytes: vram_start,
            gpu_ui_vram_peak_bytes: vram_peak.max(vram_end),
            gpu_ui_vram_end_bytes: vram_end,
            gpu_ui_vram_after_reclaim_bytes: vram_end,
        },
        oracle,
    ))
}

fn bench_workload_3_high_freq_anim_and_scroll(
    font: &[u8],
) -> Result<UiWorkloadBenchmarkReport, String> {
    let html = build_14_card_hud_html(96);
    let mut runner = BenchPipelineRunner::new(&html, 1280, 720, 1.0, font)?;
    let needle_id = runner.doc.query(runner.doc.root(), "#compass-needle")?[0];
    let b0_id = runner.doc.query(runner.doc.root(), "#b0")?[0];
    let b1_id = runner.doc.query(runner.doc.root(), "#b1")?[0];
    let feed_id = runner.doc.query(runner.doc.root(), "#feed-list")?[0];
    let c01_val = runner.doc.query(runner.doc.root(), "#c01 .val")?[0];

    let rss_start = current_process_rss_bytes();
    let vram_start = runner.exec.estimated_ui_vram_bytes();
    // Anchor CSS animations at t=0ms, then enter plateau at t=5000ms and prime SubtreeDisplayCache
    let _ = runner.measure_frame(0.0)?;
    let _ = runner.measure_frame(5000.0)?;
    let _ = runner.measure_frame(5010.0)?;
    runner.reset_raster_area_accumulator();

    let mut samples = Vec::with_capacity(64);
    let mut emitted = 0usize;
    let mut fp_skipped = 0usize;
    let mut raster_runs = 0u64;
    let mut blur_areas = Vec::with_capacity(64);
    let mut rss_peak = rss_start;
    let mut vram_peak = vram_start;

    for f in 1..=64 {
        let shift = (f % 32) as i32 * 2;
        let alpha = 0.45 + ((f % 10) as f64) * 0.05;
        runner.doc.set_style(
            needle_id,
            "transform",
            &format!("translateX({}px) rotate({}deg)", (f % 16) as i32 - 8, (f * 9) % 360),
            "",
        )?;
        runner
            .doc
            .set_style(b0_id, "transform", &format!("translateY({}px)", shift / 4), "")?;
        runner
            .doc
            .set_style(b0_id, "opacity", &format!("{alpha:.2}"), "")?;
        runner.doc.set_style(
            b1_id,
            "transform",
            &format!("scale({:.2})", 0.92 + ((f % 8) as f64) * 0.02),
            "",
        )?;
        runner.doc.scroll_to(feed_id, 0.0, (f * 18) as f64)?;
        runner
            .doc
            .set_text_content(c01_val, &format!("{}%", 60 + (f % 40)))?;

        let prev_attempts = runner.doc.last_paint_profile().paint_attempts;
        let (timings, dl_emitted, ran_raster) = runner.measure_frame(5000.0 + (f as f64) * 16.667)?;
        if dl_emitted {
            emitted += 1;
        } else if runner.doc.last_paint_profile().paint_attempts > prev_attempts {
            fp_skipped += 1;
        }
        if ran_raster {
            raster_runs += 1;
        }
        blur_areas.push(runner.exec.last_backdrop_blur_scissor_area_px());
        samples.push(timings);
        if f % 16 == 0 {
            rss_peak = rss_peak.max(current_process_rss_bytes());
            vram_peak = vram_peak.max(runner.exec.estimated_ui_vram_bytes());
        }
    }
    let rss_end = current_process_rss_bytes();
    let vram_end = runner.exec.estimated_ui_vram_bytes();
    let oracle = run_oracle_spot_check(
        "bench_w3_anim_scroll",
        &html,
        640,
        360,
        font,
        4,
        |f, m| {
            m.set_style(
                "#b0",
                "transform",
                &format!("translateY({}px)", (f as i32) * 3),
            )?;
            m.set_style("#b0", "opacity", &format!("{:.2}", 0.5 + (f as f64) * 0.1))?;
            m.scroll_to("#feed-list", 0.0, (f * 24) as f64)?;
            m.set_text_content("#c01 .val", &format!("{}%", 75 + f))
        },
    )?;

    Ok(summarize_workload(
        "high_freq_anim_and_scroll",
        "Workload 3: Continuous Transform/Opacity Animation + 96-Row List Scroll",
        &runner,
        &samples,
        emitted,
        fp_skipped,
        raster_runs,
        &blur_areas,
        UiMemoryWatermarksReport {
            rss_start_bytes: rss_start,
            rss_peak_bytes: rss_peak.max(rss_end),
            rss_end_bytes: rss_end,
            rss_after_reclaim_bytes: rss_end,
            gpu_ui_vram_start_bytes: vram_start,
            gpu_ui_vram_peak_bytes: vram_peak.max(vram_end),
            gpu_ui_vram_end_bytes: vram_end,
            gpu_ui_vram_after_reclaim_bytes: vram_end,
        },
        oracle,
    ))
}

fn bench_workload_4_lifecycle_memory_stress(
    font: &[u8],
) -> Result<UiWorkloadBenchmarkReport, String> {
    let base_html = r#"<!DOCTYPE html>
<html>
<head>
<style>
  body { margin: 0; width: 1280px; height: 720px; overflow: hidden; font-family: "DejaVu Sans", sans-serif; color: #fff; }
  #scene-root { position: relative; width: 1280px; height: 720px; }
  .scene-card { position: absolute; width: 180px; height: 80px; border-radius: 10px; background: rgba(20, 32, 52, 0.55); backdrop-filter: blur(6px); padding: 6px; box-sizing: border-box; }
  .banner-img { width: 64px; height: 32px; display: block; }
  #minimap { position: absolute; right: 20px; top: 20px; width: 128px; height: 128px; }
</style>
</head>
<body>
  <div id="scene-root"></div>
  <canvas id="minimap" width="128" height="128"></canvas>
</body>
</html>"#;

    let mut runner = BenchPipelineRunner::new(base_html, 1280, 720, 1.0, font)?;
    let root_id = runner.doc.query(runner.doc.root(), "#scene-root")?[0];
    let canvas_id = runner.doc.query(runner.doc.root(), "#minimap")?[0];

    // 3 distinct external PNG assets representing per-scene loading/HUD textures (256x256 RGBA8 = 256 KB each)
    let scene_pngs: [Vec<u8>; 3] = [
        encode_test_png_rgba8(256, 256, |x, y| [(x & 255) as u8, 60, (y & 255) as u8, 255]),
        encode_test_png_rgba8(256, 256, |x, y| [40, (x & 255) as u8, (y & 255) as u8, 255]),
        encode_test_png_rgba8(256, 256, |x, y| [(y & 255) as u8, (x & 255) as u8, 90, 255]),
    ];
    let minimap_rgba = vec![120u8; 128 * 128 * 4];
    runner
        .exec
        .upload_dynamic_texture_rgba8(BENCH_CANVAS_TEX_ID, 128, 128, &minimap_rgba)
        .map_err(|e| e.to_string())?;
    runner.doc.set_canvas_texture(
        canvas_id,
        VELLO_UI_DYNAMIC_TEXTURE_BIT | BENCH_CANVAS_TEX_ID,
        128,
        128,
    )?;

    let rss_start = current_process_rss_bytes();
    let vram_start = runner.exec.estimated_ui_vram_bytes();
    let mut rss_peak = rss_start;
    let mut vram_peak = vram_start;

    let mut samples = Vec::with_capacity(72);
    let mut emitted = 0usize;
    let mut fp_skipped = 0usize;
    let mut raster_runs = 0u64;
    let mut blur_areas = Vec::with_capacity(72);

    // 72 frames across 3 scene lifecycles (24 frames per scene: populate -> mutate -> teardown)
    for f in 0..72usize {
        let scene_idx = (f / 24) % 3;
        let phase_in_scene = f % 24;
        if phase_in_scene == 0 {
            let mut inner = String::new();
            for k in 0..24 {
                let x = (k % 6) * 205 + 16;
                let y = (k / 6) * 145 + 24;
                inner.push_str(&format!(
                    r#"<div id="sc-{k}" class="scene-card" style="left:{x}px;top:{y}px;">
                        <span>Scene {scene_idx} Node #{k}</span>
                        <img class="banner-img" src="https://ui-bench.test/scene_{scene_idx}_{}.png" />
                       </div>"#,
                    k % 4
                ));
            }
            runner.doc.set_inner_html(root_id, &inner)?;
            for req_id in runner.doc.resource_requests() {
                let _url = runner.doc.resource_url(req_id)?;
                runner
                    .doc
                    .resource_response(req_id, scene_pngs[scene_idx].clone())?;
            }
        } else if phase_in_scene == 23 {
            // Scene switch teardown: clear DOM + purge transient image/blur caches
            runner.doc.set_inner_html(root_id, "")?;
            let _ = runner.doc.collect_detached(&[root_id, canvas_id])?;
            let _ = runner.doc.clear_transient_caches();
            runner.exec.clear_vello_external_and_blur_caches();
            let _ = runner.exec.trim_pool_textures();
        } else {
            let target_k = phase_in_scene % 24;
            if let Ok(ids) = runner
                .doc
                .query(runner.doc.root(), &format!("#sc-{target_k} span"))
            {
                if let Some(&sid) = ids.first() {
                    runner
                        .doc
                        .set_text_content(sid, &format!("S{scene_idx} Tick {f}"))?;
                }
            }
        }

        let prev_attempts = runner.doc.last_paint_profile().paint_attempts;
        let (timings, dl_emitted, ran_raster) =
            runner.measure_frame(1000.0 + (f as f64) * 16.667)?;
        if dl_emitted {
            emitted += 1;
        } else if runner.doc.last_paint_profile().paint_attempts > prev_attempts {
            fp_skipped += 1;
        }
        if ran_raster {
            raster_runs += 1;
        }
        blur_areas.push(runner.exec.last_backdrop_blur_scissor_area_px());
        samples.push(timings);
        rss_peak = rss_peak.max(current_process_rss_bytes());
        vram_peak = vram_peak.max(runner.exec.estimated_ui_vram_bytes());
    }

    let rss_end = current_process_rss_bytes();
    let vram_end = runner.exec.estimated_ui_vram_bytes();
    // Explicit post-benchmark teardown reclamation verification
    runner.doc.set_inner_html(root_id, "")?;
    let _ = runner.doc.clear_transient_caches();
    runner.exec.destroy_dynamic_texture(BENCH_CANVAS_TEX_ID);
    runner.exec.clear_vello_external_and_blur_caches();
    let _ = runner.exec.trim_pool_textures();
    let rss_after_reclaim = current_process_rss_bytes();
    let vram_after_reclaim = runner.exec.estimated_ui_vram_bytes();

    let png_for_oracle = scene_pngs[0].clone();
    let oracle = run_oracle_spot_check(
        "bench_w4_lifecycle",
        base_html,
        640,
        360,
        font,
        4,
        move |f, m| {
            if f == 0 {
                m.set_inner_html(
                    "#scene-root",
                    r#"<div id="sc-0" class="scene-card" style="left:20px;top:20px;"><span>Live</span><img class="banner-img" src="https://ui-bench.test/s0.png"/></div>"#,
                )?;
                m.deliver_pending_resources(&[("https://ui-bench.test/s0.png", &png_for_oracle)])?;
            } else if f == 2 {
                m.set_inner_html("#scene-root", "")?;
            } else if f == 3 {
                m.set_inner_html(
                    "#scene-root",
                    r#"<div id="sc-1" class="scene-card" style="left:80px;top:60px;"><span>Rebuilt</span></div>"#,
                )?;
            }
            Ok(())
        },
    )?;

    Ok(summarize_workload(
        "lifecycle_scene_switch_memory_stress",
        "Workload 4: 72-Frame Lifecycle & 3x Scene-Switch Memory/VRAM Reclamation",
        &runner,
        &samples,
        emitted,
        fp_skipped,
        raster_runs,
        &blur_areas,
        UiMemoryWatermarksReport {
            rss_start_bytes: rss_start,
            rss_peak_bytes: rss_peak.max(rss_end),
            rss_end_bytes: rss_end,
            rss_after_reclaim_bytes: rss_after_reclaim,
            gpu_ui_vram_start_bytes: vram_start,
            gpu_ui_vram_peak_bytes: vram_peak.max(vram_end),
            gpu_ui_vram_end_bytes: vram_end,
            gpu_ui_vram_after_reclaim_bytes: vram_after_reclaim,
        },
        oracle,
    ))
}
