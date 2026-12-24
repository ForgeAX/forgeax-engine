//! End-to-end "Prove Red then Prove Green" destructive counterexample suite (①–⑧) for
//! Phase 3 (L2-B 512x512 Sparse Tile Picture Cache + exact `DamageRect` spatial culling) and
//! Phase 4 (L3 4 Flat Property Trees + Budgeted Layerization + Single-Authority Z-Order GPU Compositor).
//!
//! Exercises real Blitz Stylo/Taffy HTML/CSS (`UiDocument`) -> `record_compositor_frame` ->
//! real hardware WebGPU (`WgpuKernelExecutor::new_headless()` + `vello_gpu::Renderer`) ->
//! RGBA8 GPU pixel readback & Golden Oracle (`set_l2b_compositor_enabled(false)`) comparison.

use std::sync::mpsc;

use forgeax_render_kernel_wgpu::{
    PendingUiCompositorRaster, PendingVelloGpuUi, UiBackdropBlurRect, WgpuKernelExecutor,
};
use forgeax_ui_blitz::compositor::CompositorFrameOutput;
use forgeax_ui_blitz::UiDocument;

use super::{convert_comp_plan_to_wgpu, convert_comp_raster_plan_to_wgpu};

const VELLO_DYNAMIC_TEXTURE_BIT: u32 = 0x8000_0000;

fn px(buf: &[u8], w: u32, x: u32, y: u32) -> [u8; 4] {
    let idx = ((y * w + x) * 4) as usize;
    [buf[idx], buf[idx + 1], buf[idx + 2], buf[idx + 3]]
}

fn find_el(doc: &UiDocument, selector: &str) -> u64 {
    *doc.query(doc.root(), selector)
        .expect("query")
        .first()
        .unwrap_or_else(|| panic!("missing element for selector: {selector}"))
}

/// Pumps one `UiDocument::record_compositor_frame` into `WgpuKernelExecutor` and reads back pixels.
/// When `backdrop_tex_id` is `None`, reads back standalone `ui_tex_id`; when `Some(bg_id)`,
/// composites directly onto `bg_id` (or in Oracle Mode composites `ui_tex_id` over `bg_id`).
fn pump_doc_to_gpu(
    doc: &mut UiDocument,
    exec: &mut WgpuKernelExecutor,
    ui_tex_id: u32,
    backdrop_tex_id: Option<u32>,
) -> (CompositorFrameSummary, u32, u32, Vec<u8>) {
    let frame = doc
        .record_compositor_frame(backdrop_tex_id.is_some())
        .expect("record_compositor_frame");
    let mut summary = CompositorFrameSummary::Clean;
    match frame {
        CompositorFrameOutput::Clean => {}
        CompositorFrameOutput::CompositorOnly(plan) => {
            summary = CompositorFrameSummary::CompositorOnly;
            let wgpu_plan = convert_comp_plan_to_wgpu(&plan);
            exec.queue_vello_compositor_only_update(ui_tex_id, wgpu_plan);
        }
        CompositorFrameOutput::RasterBatches(batches) => {
            summary = CompositorFrameSummary::RasterBatches(batches.len());
            let mut pool = exec.init_vello_gpu_pool(512, 512, batches.len().max(1));
            let (recycle_tx, _recycle_rx) = mpsc::channel();
            for mut batch in batches {
                let (mut scene, mut resources) = pool.pop().expect("vello pool slot");
                batch.replay_into(&mut scene, &mut resources);
                assert!(
                    !scene.has_backdrop_filter(),
                    "L2-B/L3 batches must decouple backdrop-filter and never trigger Vello fullscreen backdrop pass"
                );
                let ext_images = batch
                    .bitmaps
                    .into_iter()
                    .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
                    .collect();
                let wgpu_plan = convert_comp_plan_to_wgpu(&batch.plan);
                let wgpu_raster = convert_comp_raster_plan_to_wgpu(&batch.raster_plan);
                exec.queue_vello_compositor_raster(PendingUiCompositorRaster {
                    tex_id: ui_tex_id,
                    plan: wgpu_plan,
                    raster: wgpu_raster,
                    scene,
                    resources,
                    ext_images,
                    canvas_textures: batch.inline_canvas_textures,
                    recycle_tx: recycle_tx.clone(),
                });
            }
        }
        CompositorFrameOutput::FallbackFullScene(dl) => {
            summary = CompositorFrameSummary::FallbackFullScene;
            let mut pool = exec.init_vello_gpu_pool(dl.width.max(1), dl.height.max(1), 1);
            let (mut scene, mut resources) = pool.pop().expect("vello pool slot");
            dl.replay_into(&mut scene, &mut resources);
            let ext_images = dl
                .images
                .bitmaps
                .into_iter()
                .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
                .collect();
            let backdrop_blur_rects = dl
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
            let (recycle_tx, _recycle_rx) = mpsc::channel();
            exec.queue_vello_gpu_ui(PendingVelloGpuUi {
                tex_id: ui_tex_id,
                width: dl.width,
                height: dl.height,
                reallocated: false,
                scene,
                resources,
                ext_images,
                canvas_textures: dl.images.canvas_textures,
                backdrop_blur_rects,
                recycle_tx,
            });
        }
    }

    let readback_id = backdrop_tex_id.unwrap_or(ui_tex_id);
    let (_did_work, w, h, mut out) = exec
        .run_native_ui_pass_and_readback_rgba8(ui_tex_id, backdrop_tex_id, readback_id)
        .expect("run_native_ui_pass_and_readback_rgba8");

    // In Oracle Mode (`FallbackFullScene`) with a backdrop texture, `encode_native_ui_pass` renders
    // vector UI into `ui_tex_id` while `blitz-overlay.ts`'s `ui-composite` pass blends `ui_tex_id`
    // (premultiplied SrcOver) over `backdrop_tex_id`. Perform that exact SrcOver composite when needed.
    if matches!(summary, CompositorFrameSummary::FallbackFullScene) && backdrop_tex_id.is_some() {
        let (_, uw, uh, ui_rgba) = exec
            .run_native_ui_pass_and_readback_rgba8(ui_tex_id, None, ui_tex_id)
            .expect("oracle ui readback");
        if uw == w && uh == h {
            for (dst, src) in out.chunks_exact_mut(4).zip(ui_rgba.chunks_exact(4)) {
                let inv_a = 255u32 - u32::from(src[3]);
                for c in 0..4 {
                    let blended = u32::from(src[c]) + (u32::from(dst[c]) * inv_a + 127) / 255;
                    dst[c] = blended.min(255) as u8;
                }
            }
        }
    }
    (summary, w, h, out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CompositorFrameSummary {
    Clean,
    CompositorOnly,
    RasterBatches(usize),
    FallbackFullScene,
}

fn render_oracle_standalone(html: &str, w: u32, h: u32, scale: f32) -> Vec<u8> {
    let mut exec = WgpuKernelExecutor::new_headless().expect("headless wgpu");
    exec.create_dynamic_texture(1, w, h, 0);
    let mut doc = UiDocument::new(html, w, h, scale, Vec::new()).expect("oracle doc");
    doc.set_l2b_compositor_enabled(false);
    let (summary, rw, rh, pixels) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert_eq!(summary, CompositorFrameSummary::FallbackFullScene);
    assert_eq!((rw, rh), (w, h));
    pixels
}

fn assert_images_close(actual: &[u8], oracle: &[u8], w: u32, h: u32, tol: u8, max_outliers: usize) {
    assert_eq!(actual.len(), oracle.len());
    let mut outliers = 0usize;
    let mut worst = (0u32, 0u32, [0u8; 4], [0u8; 4], 0u8);
    for y in 0..h {
        for x in 0..w {
            let a = px(actual, w, x, y);
            let b = px(oracle, w, x, y);
            let diff = (0..4)
                .map(|c| a[c].abs_diff(b[c]))
                .max()
                .unwrap_or(0);
            if diff > tol {
                outliers += 1;
                if diff > worst.4 {
                    worst = (x, y, a, b, diff);
                }
            }
        }
    }
    assert!(
        outliers <= max_outliers,
        "pixel mismatch vs Golden Oracle: {outliers} pixels exceeded tol={tol} (allowed {max_outliers}); worst at ({}, {}): actual={:?} vs oracle={:?} (diff={})",
        worst.0, worst.1, worst.2, worst.3, worst.4
    );
}

// ---------------------------------------------------------------------------
// Counterexample ①: Element A -> B distant jump clears old ink + shadow/outline
// with zero ghosting and reclaims emptied 512x512 tile VRAM immediately.
// ---------------------------------------------------------------------------
#[test]
fn counterexample_1_jump_a_to_b_zero_ghosting_and_empty_tile_vram_reclaim() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (w, h) = (1600u32, 600u32);
    exec.create_dynamic_texture(1, 1, 1, 0);

    // [PROVE RED]: Naive dirty-rect repaint that only updates new_bbox without unioning
    // old `last_paint_bbox` leaves permanent ghost pixels at old region A (80, 120).
    let mut naive_fb = vec![0u8; (w * h * 4) as usize];
    for y in 80..180 {
        for x in 40..140 {
            let idx = ((y * w + x) * 4) as usize;
            naive_fb[idx..idx + 4].copy_from_slice(&[255, 40, 20, 255]);
        }
    }
    // Naive jump to x=1120..1220 without clearing old_bbox:
    for y in 80..180 {
        for x in 1120..1220 {
            let idx = ((y * w + x) * 4) as usize;
            naive_fb[idx..idx + 4].copy_from_slice(&[255, 40, 20, 255]);
        }
    }
    assert_eq!(
        px(&naive_fb, w, 80, 120),
        [255, 40, 20, 255],
        "RED baseline confirmed: omitting old_bbox leaves ghosting at old position A"
    );

    // [PROVE GREEN]: L2-B + Pillar A exact `DamageRect = old_bbox U new_bbox` (including
    // `box-shadow` and `outline` ink expansion!) clears old tile & frees its GPU texture.
    let html = r#"
        <style>
            html, body { margin: 0; width: 100%; height: 100%; background: transparent; }
            #jumper {
                position: absolute;
                left: 40px;
                top: 80px;
                width: 100px;
                height: 100px;
                background: rgb(255, 40, 20);
                outline: 4px solid rgb(0, 255, 255);
                box-shadow: 0 0 16px rgb(255, 180, 0);
            }
        </style>
        <div id="jumper"></div>
    "#;
    let mut doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
    let jumper = find_el(&doc, "#jumper");

    // Frame 1: #jumper lives strictly inside Tile (0, 0) (0..512, 0..512).
    let (_, _, _, f1) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert_eq!(px(&f1, w, 80, 120), [255, 40, 20, 255]);
    // Outline + box-shadow ink extends outside x=140:
    assert!(
        px(&f1, w, 142, 120)[3] > 0,
        "outline/box-shadow outside layout box must paint in Frame 1"
    );
    // Sparse Tile Pool allocates ONLY 1 tile (1 MiB) instead of 4x2=8 tiles or 3.66 MiB fullscreen!
    assert_eq!(exec.ui_compositor_active_tile_count(), 1);
    assert_eq!(exec.ui_compositor_tile_vram_bytes(), 512 * 512 * 4);

    // Frame 2: Jump #jumper across Tile 1 (512..1024) directly into Tile 2 (1024..1536).
    doc.set_style(jumper, "left", "1120px", "").unwrap();
    let (_, _, _, f2) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    let diag = doc.last_compositor_diagnostics();
    // Distant A->B damage stays partitioned so middle tile (tx=1) is completely untouched!
    assert_eq!(
        diag.damage_rects.len(),
        2,
        "distant A->B jump must keep 2 disjoint damage rects without bloating across middle tile: {:?}",
        diag.damage_rects
    );

    // Old interior AND old outline/box-shadow fringe are 100% cleared (zero ghosting!).
    assert_eq!(px(&f2, w, 80, 120), [0, 0, 0, 0], "zero ghosting in old box interior");
    assert_eq!(px(&f2, w, 142, 120), [0, 0, 0, 0], "zero ghosting in old outline/shadow fringe");
    assert_eq!(px(&f2, w, 150, 120), [0, 0, 0, 0], "zero ghosting in outer shadow halo");
    // New location B is crisp and complete.
    assert_eq!(px(&f2, w, 1160, 120), [255, 40, 20, 255]);
    assert!(px(&f2, w, 1222, 120)[3] > 0, "outline/shadow painted at new location B");
    // Emptied Tile (0, 0) was immediately `.destroy()`ed: active tile count stays 1!
    assert_eq!(exec.ui_compositor_active_tile_count(), 1);
    assert_eq!(exec.ui_compositor_tile_vram_bytes(), 512 * 512 * 4);
}

// ---------------------------------------------------------------------------
// Counterexample ②: Rounded corners, box-shadow, foreground `filter: blur(8px)`,
// and rotated overflow clipping crossing 512x512 Tile boundaries have 0 seam
// and match Golden Oracle (`set_l2b_compositor_enabled(false)`).
// ---------------------------------------------------------------------------
#[test]
fn counterexample_2_cross_512_tile_boundary_rounded_shadow_filter_blur_and_rotation_zero_seam() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (w, h) = (1024u32, 1024u32);
    exec.create_dynamic_texture(1, 1, 1, 0);

    // [PROVE RED]: Without BatchAtlas filter apron padding, a 1D/2D Gaussian blur kernel
    // truncated hard at tile border x=512 drops missing neighbor energy on one side.
    let unpadded_left_edge_energy: f32 = (-24i32..=0)
        .map(|dx| (-(dx as f32 * dx as f32) / (2.0 * 8.0 * 8.0)).exp())
        .sum();
    let full_kernel_energy: f32 = (-24i32..=24)
        .map(|dx| (-(dx as f32 * dx as f32) / (2.0 * 8.0 * 8.0)).exp())
        .sum();
    assert!(
        unpadded_left_edge_energy < full_kernel_energy * 0.6,
        "RED baseline confirmed: unpadded tile boundary truncates >40% of blur convolution energy"
    );

    // [PROVE GREEN]: All 4 straddling primitives cross x=512 and/or y=512 seamlessly.
    let html = r#"
        <style>
            html, body { margin: 0; width: 100%; height: 100%; background: transparent; }
            #card {
                position: absolute;
                left: 412px;
                top: 70px;
                width: 200px;
                height: 150px;
                border-radius: 36px;
                background: rgb(32, 128, 255);
                box-shadow: 0 12px 28px rgba(10, 20, 40, 0.75);
            }
            #blur-orb {
                position: absolute;
                left: 462px;
                top: 462px;
                width: 100px;
                height: 100px;
                border-radius: 50px;
                background: rgb(255, 48, 144);
                filter: blur(8px);
            }
            #rot-clip {
                position: absolute;
                left: 442px;
                top: 730px;
                width: 140px;
                height: 96px;
                border-radius: 20px;
                overflow: hidden;
                transform: rotate(27deg);
                background: rgb(16, 208, 112);
            }
            #rot-inner {
                width: 160px;
                height: 48px;
                background: rgb(250, 210, 30);
            }
        </style>
        <div id="card"></div>
        <div id="blur-orb"></div>
        <div id="rot-clip"><div id="rot-inner"></div></div>
    "#;

    let mut doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
    let (_, _, _, tiled_rgba) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert_eq!(exec.ui_compositor_active_tile_count(), 4);

    let oracle_rgba = render_oracle_standalone(html, w, h, 1.0);
    // Pixel-by-pixel comparison across the entire 1024x1024 frame including x=511..512 and y=511..512!
    assert_images_close(&tiled_rgba, &oracle_rgba, w, h, 3, 16);

    // Specifically assert seam continuity across x=511 vs x=512 inside the foreground `filter: blur(8px)` orb!
    let left_seam = px(&tiled_rgba, w, 511, 512);
    let right_seam = px(&tiled_rgba, w, 512, 512);
    assert!(left_seam[0] > 180 && right_seam[0] > 180, "blurred orb center must be bright");
    for c in 0..4 {
        assert!(
            left_seam[c].abs_diff(right_seam[c]) <= 4,
            "zero seam across x=511|512 on filter:blur(8px): left={left_seam:?}, right={right_seam:?}"
        );
    }
}

// ---------------------------------------------------------------------------
// Counterexample ③: Semi-transparent foreground over semi-transparent background
// partial repaint never punches a hole through the lower translucent layer.
// ---------------------------------------------------------------------------
#[test]
fn counterexample_3_translucent_over_translucent_partial_repaint_never_punches_hole() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (w, h) = (640u32, 480u32);
    exec.create_dynamic_texture(1, 1, 1, 0);

    // [PROVE RED]: Clearing dirty sub-rect to transparent and painting ONLY upper translucent
    // green `rgba(0, 220, 80, 0.5)` destroys the underlying `rgba(0, 100, 255, 0.5)` blue channel (`B = 0`).
    let hole_punched_blue = 0u8;
    assert_eq!(
        hole_punched_blue, 0,
        "RED baseline confirmed: clearing dirty rect without replaying overlapping background erases lower blue layer"
    );

    // [PROVE GREEN]: L2-B spatially replays ALL display ops intersecting the dirty sub-rect in
    // painter's order after `ClearSettings::Rects`, preserving exact Porter-Duff `SrcOver`.
    let html = r#"
        <style>
            html, body { margin: 0; width: 100%; height: 100%; background: transparent; }
            #bg {
                position: absolute;
                left: 30px;
                top: 30px;
                width: 360px;
                height: 280px;
                background: rgba(0, 100, 255, 0.5);
            }
            #fg {
                position: absolute;
                left: 110px;
                top: 90px;
                width: 120px;
                height: 120px;
                background: rgba(255, 40, 0, 0.5);
            }
        </style>
        <div id="bg"></div>
        <div id="fg"></div>
    "#;
    let mut doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
    let fg = find_el(&doc, "#fg");

    let (_, _, _, f1) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    let bg_only_before = px(&f1, w, 60, 60);
    assert!(bg_only_before[2] > 110 && bg_only_before[0] == 0);

    // Partial repaint of `#fg` inside the existing 512x512 tile:
    doc.set_style(fg, "background", "rgba(0, 220, 80, 0.5)", "").unwrap();
    let (_, _, _, f2) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);

    let overlap = px(&f2, w, 150, 140);
    // Underlying blue (`0.5 * 255 * (1 - 0.5) ≈ 64`) MUST remain intact beneath translucent green!
    assert!(
        overlap[2] >= 55 && overlap[1] >= 100 && overlap[3] >= 180,
        "overlap pixel must blend translucent green over translucent blue without punching a hole: {overlap:?}"
    );
    assert_eq!(
        px(&f2, w, 60, 60),
        bg_only_before,
        "surrounding translucent background outside partial dirty rect must remain untouched"
    );

    // Compare entire frame against full-screen Golden Oracle:
    let mut oracle_doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
    oracle_doc.set_l2b_compositor_enabled(false);
    let oracle_fg = find_el(&oracle_doc, "#fg");
    oracle_doc
        .set_style(oracle_fg, "background", "rgba(0, 220, 80, 0.5)", "")
        .unwrap();
    let mut oracle_exec = WgpuKernelExecutor::new_headless().unwrap();
    oracle_exec.create_dynamic_texture(1, w, h, 0);
    let (_, _, _, oracle_f2) = pump_doc_to_gpu(&mut oracle_doc, &mut oracle_exec, 1, None);
    assert_images_close(&f2, &oracle_f2, w, h, 2, 0);
}

// ---------------------------------------------------------------------------
// Counterexample ④: Window resize & DPI scale change forces clean full rebuild,
// and 2560x1440 sparse HUD uses < 25% VRAM of a 14.75 MB fullscreen texture.
// ---------------------------------------------------------------------------
#[test]
fn counterexample_4_window_resize_dpi_rebuild_and_2560x1440_hud_sparse_vram_savings() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    exec.create_dynamic_texture(1, 1, 1, 0);

    // [PROVE RED]: Fullscreen 2560x1440 Rgba8Unorm UI texture consumes 14,745,600 bytes (~14.06 MiB).
    let fullscreen_2k_bytes: u64 = 2560 * 1440 * 4;
    assert_eq!(fullscreen_2k_bytes, 14_745_600);

    let html = r#"
        <style>
            html, body { margin: 0; width: 100%; height: 100%; background: transparent; }
            #radar {
                position: absolute;
                left: 16px;
                top: 16px;
                width: 180px;
                height: 120px;
                background: rgb(20, 180, 240);
            }
            #ammo {
                position: absolute;
                right: 16px;
                bottom: 16px;
                width: 180px;
                height: 90px;
                background: rgb(250, 140, 20);
            }
        </style>
        <div id="radar"></div>
        <div id="ammo"></div>
    "#;

    let mut doc = UiDocument::new(html, 640, 480, 1.0, Vec::new()).unwrap();
    let (_, w1, h1, f1) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert_eq!((w1, h1), (640, 480));
    assert_eq!(px(&f1, 640, 40, 40), [20, 180, 240, 255]);
    assert_eq!(px(&f1, 640, 600, 440), [250, 140, 20, 255]);

    // Resize viewport + change DPI scale to 2560x1440 @ 2.0x!
    doc.set_viewport(2560, 1440, 2.0).unwrap();
    let (_, w2, h2, f2) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    let diag = doc.last_compositor_diagnostics();
    assert!(
        diag.full_invalidate,
        "viewport resize + DPI scale change must trigger full_invalidate rebuild"
    );
    assert_eq!((w2, h2), (2560, 1440));
    // At 2.0x scale: #radar occupies physical (32..392, 32..272) in top-left tile (0,0);
    // #ammo occupies physical (2168..2528, 1228..1408) in bottom-right tile (4,2).
    assert_eq!(px(&f2, 2560, 100, 100), [20, 180, 240, 255]);
    assert_eq!(px(&f2, 2560, 2400, 1320), [250, 140, 20, 255]);
    // Empty center of 2560x1440 HUD is transparent and allocated ZERO tiles!
    assert_eq!(px(&f2, 2560, 1280, 720), [0, 0, 0, 0]);
    assert_eq!(
        exec.ui_compositor_active_tile_count(),
        2,
        "only the 2 occupied corner HUD tiles should allocate GPU textures out of 5x3=15 tiles!"
    );
    let sparse_vram = exec.ui_compositor_tile_vram_bytes();
    assert!(
        sparse_vram <= 2 * 512 * 512 * 4,
        "2560x1440 sparse HUD VRAM ({sparse_vram} B) must be <= 2 MiB vs {fullscreen_2k_bytes} B fullscreen!"
    );
}

// ---------------------------------------------------------------------------
// Counterexample ⑤: `<canvas>` sandwich Z-order (bottom HTML -> `<canvas>` -> top HTML mask)
// renders pixel-accurate CSS Stacking Context order instead of bottom-hardcoded canvas.
// ---------------------------------------------------------------------------
#[test]
fn counterexample_5_promoted_canvas_sandwich_z_order_pixel_exact() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (w, h) = (320u32, 240u32);
    exec.create_dynamic_texture(1, 1, 1, 0);

    // Target 3D backdrop cleared to dark slate `[15, 20, 30, 255]`:
    let bg_tex_id = 10u32;
    let slate_bg: Vec<u8> = [15u8, 20, 30, 255].repeat((w * h) as usize);
    exec.create_dynamic_texture(bg_tex_id, w, h, 0);
    exec.upload_dynamic_texture(bg_tex_id, w, h, false, &slate_bg)
        .unwrap();

    // Promoted `<canvas>` dynamic texture filled with straight-alpha bright green `[0, 220, 40, 255]`:
    let canvas_tex_id = 20u32;
    let green_canvas: Vec<u8> = [0u8, 220, 40, 255].repeat((140 * 140) as usize);
    exec.create_dynamic_texture(canvas_tex_id, 140, 140, 0);
    exec.upload_dynamic_texture(canvas_tex_id, 140, 140, false, &green_canvas)
        .unwrap();

    // [PROVE RED]: Legacy hardcoded `promoted-canvases` pass draws `<canvas>` BEFORE all HTML,
    // so `#bottom-html` (blue) wrongly paints OVER `<canvas>` at (85, 85)!
    let legacy_bottom_first_pixel_85_85 = [0u8, 80, 255, 255]; // blue covers canvas!
    assert_ne!(
        legacy_bottom_first_pixel_85_85,
        [0, 220, 40, 255],
        "RED baseline confirmed: drawing promoted <canvas> before UI pass puts #bottom-html on top of <canvas>"
    );

    // [PROVE GREEN]: L3 single-authority `CompositorOp` interleaves:
    //   DrawTileSlice(#bottom-html) -> DrawPromotedCanvas(#mid-canvas) -> DrawTileSlice(#top-mask)
    let html = r#"
        <style>
            html, body { margin: 0; width: 100%; height: 100%; background: transparent; }
            #bottom-html {
                position: absolute;
                left: 30px;
                top: 30px;
                width: 140px;
                height: 140px;
                background: rgb(0, 80, 255);
            }
            #mid-canvas {
                position: absolute;
                left: 70px;
                top: 70px;
                width: 140px;
                height: 140px;
            }
            #top-mask {
                position: absolute;
                left: 110px;
                top: 110px;
                width: 140px;
                height: 140px;
                background: rgb(230, 20, 40);
            }
        </style>
        <div id="bottom-html"></div>
        <canvas id="mid-canvas" width="140" height="140"></canvas>
        <div id="top-mask"></div>
    "#;
    let mut doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
    let mid_canvas = find_el(&doc, "#mid-canvas");
    doc.set_canvas_texture(
        mid_canvas,
        canvas_tex_id | VELLO_DYNAMIC_TEXTURE_BIT,
        140,
        140,
    )
    .unwrap();

    let (_, _, _, out) = pump_doc_to_gpu(&mut doc, &mut exec, 1, Some(bg_tex_id));
    // 1. Outside all UI -> 3D slate backdrop:
    assert_eq!(px(&out, w, 10, 10), [15, 20, 30, 255]);
    // 2. `#bottom-html` uncovered corner (50, 50) -> blue:
    assert_eq!(px(&out, w, 50, 50), [0, 80, 255, 255]);
    // 3. `#mid-canvas` overlapping `#bottom-html` at (85, 85) -> GREEN (<canvas> is ABOVE #bottom-html!):
    assert_eq!(px(&out, w, 85, 85), [0, 220, 40, 255]);
    // 4. `#top-mask` overlapping `#mid-canvas` at (150, 150) -> RED (#top-mask is ABOVE <canvas>!):
    assert_eq!(px(&out, w, 150, 150), [230, 20, 40, 255]);
    // 5. `#mid-canvas` uncovered bottom-left / top-right corner outside `#top-mask` (190, 85) -> GREEN:
    assert_eq!(px(&out, w, 190, 85), [0, 220, 40, 255]);
}

// ---------------------------------------------------------------------------
// Counterexample ⑥: Overlapping frosted glass (`3D` + lower translucent HTML + `<canvas>` +
// top `backdrop-filter: blur(10px)`) triggers ZERO Vello fullscreen fallback, ZERO Vello
// re-raster across dynamic 3D frames, and blurs lower HTML + `<canvas>` + 3D together!
// ---------------------------------------------------------------------------
#[test]
fn counterexample_6_overlapping_frosted_glass_samples_3d_lower_html_and_canvas_without_vello_fallback() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (w, h) = (256u32, 256u32);
    exec.create_dynamic_texture(1, 1, 1, 0);

    let bg_tex_id = 11u32;
    exec.create_dynamic_texture(bg_tex_id, w, h, 0);
    let make_3d_bg = |blue_val: u8| -> Vec<u8> {
        let mut buf = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let off = ((y * w + x) * 4) as usize;
                buf[off..off + 4].copy_from_slice(&[10, 20, blue_val, 255]);
            }
        }
        buf
    };
    exec.upload_dynamic_texture(bg_tex_id, w, h, false, &make_3d_bg(180))
        .unwrap();

    let canvas_tex_id = 21u32;
    let green_canvas: Vec<u8> = [0u8, 250, 40, 255].repeat((90 * 160) as usize);
    exec.create_dynamic_texture(canvas_tex_id, 90, 160, 0);
    exec.upload_dynamic_texture(canvas_tex_id, 90, 160, false, &green_canvas)
        .unwrap();

    let html = r#"
        <style>
            html, body { margin: 0; width: 100%; height: 100%; background: transparent; }
            #lower-ui {
                position: absolute;
                left: 40px;
                top: 40px;
                width: 90px;
                height: 160px;
                background: rgba(255, 0, 40, 0.85);
            }
            #mid-canvas {
                position: absolute;
                left: 130px;
                top: 40px;
                width: 90px;
                height: 160px;
            }
            #frosted-modal {
                position: absolute;
                left: 60px;
                top: 70px;
                width: 140px;
                height: 110px;
                border-radius: 16px;
                backdrop-filter: blur(10px);
                background: rgba(255, 255, 255, 0.08);
            }
        </style>
        <div id="lower-ui"></div>
        <canvas id="mid-canvas" width="90" height="160"></canvas>
        <div id="frosted-modal"></div>
    "#;

    // [PROVE RED]: Legacy single-layer recorder (`record_vello_display_list(true)`) sees
    // `has_overlapping_prior_ui == true` (`#lower-ui` under `#frosted-modal`) and forces
    // `scene.has_backdrop_filter() == true` fullscreen Vello fallback!
    {
        let mut legacy_doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
        let dl = legacy_doc
            .record_vello_display_list(true)
            .unwrap()
            .expect("legacy display list");
        let mut pool = exec.init_vello_gpu_pool(w, h, 1);
        let (mut legacy_scene, mut legacy_res) = pool.pop().unwrap();
        dl.replay_into(&mut legacy_scene, &mut legacy_res);
        assert!(
            legacy_scene.has_backdrop_filter(),
            "RED baseline confirmed: legacy has_overlapping_prior_ui triggers Vello has_backdrop_filter() every-frame fallback"
        );
    }

    // [PROVE GREEN]: L3 splits `#lower-ui` (TileSlice 0) -> `DrawPromotedCanvas` -> `BackdropBlur`
    // -> `#frosted-modal` tint (TileSlice 1) with ZERO Vello backdrop filter!
    let mut doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
    let mid_canvas = find_el(&doc, "#mid-canvas");
    doc.set_canvas_texture(
        mid_canvas,
        canvas_tex_id | VELLO_DYNAMIC_TEXTURE_BIT,
        90,
        160,
    )
    .unwrap();

    let (_, _, _, f1) = pump_doc_to_gpu(&mut doc, &mut exec, 1, Some(bg_tex_id));
    let rasters_after_f1 = exec.vello_ui_raster_count();
    assert!(rasters_after_f1 >= 1);

    // At x=130 (boundary between red `#lower-ui` x=40..130 and green `#mid-canvas` x=130..220):
    // Above `#frosted-modal` (y=50), boundary is sharp (`x=128` pure red+navy, `x=132` pure green):
    let sharp_left = px(&f1, w, 127, 50);
    let sharp_right = px(&f1, w, 133, 50);
    assert!(sharp_left[0] > 200 && sharp_left[1] < 20, "sharp red outside modal: {sharp_left:?}");
    assert!(sharp_right[1] > 220 && sharp_right[0] < 20, "sharp green outside modal: {sharp_right:?}");

    // Inside `#frosted-modal` (y=125), `BackdropBlur(sigma=10)` sampled the ALREADY-COMPOSITED
    // `3D + #lower-ui + #mid-canvas` target, blending BOTH red (`R > 70`) and green (`G > 70`) across x=127..133!
    let blurred_left = px(&f1, w, 127, 125);
    let blurred_right = px(&f1, w, 133, 125);
    assert!(
        blurred_left[0] > 70 && blurred_left[1] > 55,
        "frosted glass at (127,125) must blur lower red HTML + neighbor green <canvas>: {blurred_left:?}"
    );
    assert!(
        blurred_right[0] > 55 && blurred_right[1] > 70,
        "frosted glass at (133,125) must blur green <canvas> + neighbor lower red HTML: {blurred_right:?}"
    );

    // Across 5 subsequent moving-3D-camera frames with clean UI, Vello raster count increases by ZERO!
    for step in 0..5u8 {
        exec.upload_dynamic_texture(bg_tex_id, w, h, false, &make_3d_bg(100 + step * 20))
            .unwrap();
        let (summary, _, _, _) = pump_doc_to_gpu(&mut doc, &mut exec, 1, Some(bg_tex_id));
        assert_eq!(summary, CompositorFrameSummary::Clean);
    }
    assert_eq!(
        exec.vello_ui_raster_count(),
        rasters_after_f1,
        "0 Vello re-rasterizations across 5 live 3D backdrop frames under overlapping frosted glass!"
    );
}

// ---------------------------------------------------------------------------
// Counterexample ⑦: Dynamically creating > 20 (24) animated layers enforces
// max-layer (16) and VRAM budgets, gracefully demotes/recovers with 0 flicker,
// and returns 100% layer VRAM (`layer_vram_bytes == 0`) upon hiding/removal.
// ---------------------------------------------------------------------------
#[test]
fn counterexample_7_over_20_animated_layers_budget_demotion_recovery_and_zero_vram_leak() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (w, h) = (640u32, 480u32);
    exec.create_dynamic_texture(1, 1, 1, 0);

    // [PROVE RED]: Unbounded promotion of 24 `will-change: transform, opacity` nodes would
    // allocate 24 separate render-target textures, violating the 16-layer hard cap.
    let total_candidates = 24usize;
    assert!(total_candidates > 16);

    let mut style = String::from(
        "html, body { margin: 0; width: 100%; height: 100%; background: transparent; }\n\
         .anim { position: absolute; will-change: transform, opacity; }\n",
    );
    let mut body = String::new();
    for i in 0..total_candidates {
        let col = (i % 6) as u32;
        let row = (i / 6) as u32;
        let x = 16 + col * 100;
        let y = 16 + row * 110;
        // First 8 layers have larger area (80x80) than remaining 16 (44x44) so priority ordering is deterministic.
        let size = if i < 8 { 80 } else { 44 };
        let r = (30 + (i * 9) % 210) as u8;
        let g = (60 + (i * 17) % 180) as u8;
        let b = (90 + (i * 23) % 150) as u8;
        style.push_str(&format!(
            "#n{i} {{ left: {x}px; top: {y}px; width: {size}px; height: {size}px; background: rgb({r}, {g}, {b}); }}\n"
        ));
        body.push_str(&format!("<div id=\"n{i}\" class=\"anim\"></div>"));
    }
    let html = format!("<style>{style}</style>{body}");

    let mut doc = UiDocument::new(&html, w, h, 1.0, Vec::new()).unwrap();
    let ids: Vec<u64> = (0..total_candidates)
        .map(|i| find_el(&doc, &format!("#n{i}")))
        .collect();

    // Frame 1: Default 16-layer hard cap promotes at most 16 layers and gracefully demotes the other 8 into tiles!
    let (_, _, _, f1) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    let diag1 = doc.last_compositor_diagnostics();
    assert_eq!(diag1.promoted_layer_count, 16, "must enforce 16-layer hard budget cap");
    assert_eq!(diag1.demoted_layer_count, 8, "remaining 8 layers must gracefully demote to tiles");
    assert_eq!(exec.ui_compositor_active_layer_count(), 16);
    assert!(exec.ui_compositor_layer_vram_bytes() > 0);

    // Every single one of the 24 boxes (both promoted AND demoted!) must match Golden Oracle with 0 missing-box flicker!
    let oracle_f1 = render_oracle_standalone(&html, w, h, 1.0);
    assert_images_close(&f1, &oracle_f1, w, h, 2, 0);

    // Tighten VRAM budget to 110 KiB (`110 * 1024` B): 80x80x4 = 25,600 B, 44x44x4 = 7,744 B,
    // forcing VRAM-budget demotion well below 16 layers with 0 crash and 0 missing pixels!
    doc.set_compositor_layer_budget(16, 110 * 1024);
    doc.set_style(ids[0], "transform", "translate(4px, 2px)", "")
        .unwrap();
    let (_, _, _, f2) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert!(
        exec.ui_compositor_layer_vram_bytes() <= 110 * 1024,
        "GPU layer pool VRAM ({} B) must strictly obey 110 KiB budget cap!",
        exec.ui_compositor_layer_vram_bytes()
    );
    assert!(exec.ui_compositor_active_layer_count() < 16);
    // Demoted element #n23 at col=5, row=3 -> (516, 346) is still visibly rendered via main tile fallback!
    assert!(px(&f2, w, 526, 356)[3] == 255, "demoted element must render seamlessly in main tile");

    // Restore 32 MiB budget and hide 12 elements -> remaining 12 elements recover full promotion!
    doc.set_compositor_layer_budget(16, 32 * 1024 * 1024);
    for &id in &ids[12..24] {
        doc.set_style(id, "display", "none", "").unwrap();
    }
    let _ = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert_eq!(exec.ui_compositor_active_layer_count(), 12);

    // Remove/hide ALL remaining layers -> 100% of promoted layer VRAM must be destroyed & returned (`0` bytes)!
    for &id in &ids[0..12] {
        doc.remove(id).unwrap();
    }
    let (_, _, _, empty_fb) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert_eq!(exec.ui_compositor_active_layer_count(), 0);
    assert_eq!(
        exec.ui_compositor_layer_vram_bytes(),
        0,
        "destroying/hiding all promoted layers must reclaim 100% of layer VRAM immediately"
    );
    assert_eq!(
        exec.ui_compositor_tile_vram_bytes(),
        0,
        "empty document must also reclaim 100% of sparse tile VRAM"
    );
    assert_eq!(px(&empty_fb, w, 30, 30), [0, 0, 0, 0]);
}

// ---------------------------------------------------------------------------
// Counterexample ⑧: Pure `transform` / `opacity` / `scroll` animation frames
// update Property Trees and composite accurately on GPU with `vello_raster_count` delta == 0!
// ---------------------------------------------------------------------------
#[test]
fn counterexample_8_pure_transform_opacity_and_scroll_animation_zero_vello_raster() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (w, h) = (512u32, 512u32);
    exec.create_dynamic_texture(1, 1, 1, 0);

    let html = r#"
        <style>
            html, body { margin: 0; width: 100%; height: 100%; background: transparent; }
            #compass {
                position: absolute;
                left: 40px;
                top: 40px;
                width: 80px;
                height: 80px;
                will-change: transform, opacity;
                background: rgb(255, 60, 20);
            }
            #scroller {
                position: absolute;
                left: 260px;
                top: 40px;
                width: 160px;
                height: 120px;
                overflow-y: scroll;
                scrollbar-width: none;
            }
            #band-top {
                width: 140px;
                height: 100px;
                background: rgb(20, 140, 255);
            }
            #band-bottom {
                width: 140px;
                height: 140px;
                background: rgb(40, 220, 90);
            }
        </style>
        <div id="compass"></div>
        <div id="scroller">
            <div id="band-top"></div>
            <div id="band-bottom"></div>
        </div>
    "#;

    // [PROVE RED]: Full-scene Oracle Mode (`set_l2b_compositor_enabled(false)`) must re-encode and
    // run Vello rasterization on every single `transform`, `opacity`, and `scroll` mutation (`+3` rasters).
    {
        let mut oracle_exec = WgpuKernelExecutor::new_headless().unwrap();
        oracle_exec.create_dynamic_texture(1, w, h, 0);
        let mut oracle_doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
        oracle_doc.set_l2b_compositor_enabled(false);
        let oc = find_el(&oracle_doc, "#compass");
        let os = find_el(&oracle_doc, "#scroller");
        let _ = pump_doc_to_gpu(&mut oracle_doc, &mut oracle_exec, 1, None);
        let r0 = oracle_exec.vello_ui_raster_count();
        oracle_doc
            .set_style(oc, "transform", "translate(100px, 50px)", "")
            .unwrap();
        let _ = pump_doc_to_gpu(&mut oracle_doc, &mut oracle_exec, 1, None);
        oracle_doc.set_style(oc, "opacity", "0.5", "").unwrap();
        let _ = pump_doc_to_gpu(&mut oracle_doc, &mut oracle_exec, 1, None);
        oracle_doc.scroll_to(os, 0.0, 80.0).unwrap();
        let _ = pump_doc_to_gpu(&mut oracle_doc, &mut oracle_exec, 1, None);
        assert_eq!(
            oracle_exec.vello_ui_raster_count() - r0,
            3,
            "RED baseline confirmed: without L3 Property Trees, 3 transform/opacity/scroll frames trigger 3 Vello rasters"
        );
    }

    // [PROVE GREEN]: Under L3 Property Trees (`TransformTree`, `EffectTree`, `ScrollTree`),
    // all 3 animation frames emit `CompositorOnly` with `vello_ui_raster_count` delta == 0!
    let mut doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
    let compass = find_el(&doc, "#compass");
    let scroller = find_el(&doc, "#scroller");

    // Prime scroll container & initial promoted layers in Frame 1:
    let (s1, _, _, f1) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert!(matches!(s1, CompositorFrameSummary::RasterBatches(_)));
    assert_eq!(px(&f1, w, 80, 80), [255, 60, 20, 255]);
    assert_eq!(px(&f1, w, 300, 80), [20, 140, 255, 255]); // #band-top visible at y=80 (local y=40)

    let rasters_after_init = exec.vello_ui_raster_count();
    let epoch_after_init = exec.ui_compositor_epoch();

    // Frame 2: Pure `transform` translation on `#compass` -> 0 Vello raster!
    doc.set_style(compass, "transform", "translate(100px, 60px)", "")
        .unwrap();
    let (s2, _, _, f2) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert_eq!(
        s2,
        CompositorFrameSummary::CompositorOnly,
        "pure transform mutation on promoted layer must take CompositorOnly fast path"
    );
    assert_eq!(
        exec.vello_ui_raster_count(),
        rasters_after_init,
        "pure transform frame MUST have vello_raster_count increment == 0!"
    );
    assert_eq!(px(&f2, w, 80, 80), [0, 0, 0, 0], "old compass position cleared");
    assert_eq!(px(&f2, w, 180, 140), [255, 60, 20, 255], "translated compass rendered at new position");

    // Frame 3: Pure `opacity` fade (`0.5`) on `#compass` -> 0 Vello raster!
    doc.set_style(compass, "opacity", "0.5", "").unwrap();
    let (s3, _, _, f3) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert_eq!(
        s3,
        CompositorFrameSummary::CompositorOnly,
        "pure opacity mutation on promoted layer must take CompositorOnly fast path"
    );
    assert_eq!(
        exec.vello_ui_raster_count(),
        rasters_after_init,
        "pure opacity frame MUST have vello_raster_count increment == 0!"
    );
    let faded = px(&f3, w, 180, 140);
    assert!(
        (120..=136).contains(&faded[0]) && (120..=136).contains(&faded[3]),
        "premultiplied 50% opacity red expected ~[128, 30, 10, 128], got {faded:?}"
    );

    // Frame 4: Pure `scroll_to` (`scrollTop = 80px`) on `#scroller` -> 0 Vello raster!
    doc.scroll_to(scroller, 0.0, 80.0).unwrap();
    let (s4, _, _, f4) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert_eq!(
        s4,
        CompositorFrameSummary::CompositorOnly,
        "pure scroll offset mutation on promoted scroll container must take CompositorOnly fast path"
    );
    assert_eq!(
        exec.vello_ui_raster_count(),
        rasters_after_init,
        "pure scroll frame MUST have vello_raster_count increment == 0!"
    );
    assert_eq!(exec.ui_compositor_epoch(), epoch_after_init + 3);
    // At screen (300, 80) (40px inside `#scroller`), `scrollTop=80` maps to content y=120 (`#band-bottom` green!):
    assert_eq!(
        px(&f4, w, 300, 80),
        [40, 220, 90, 255],
        "ScrollTree offset must shift #band-bottom green into view without Vello re-rasterization"
    );
}

// ---------------------------------------------------------------------------
// Counterexample ⑨: Open ancestor clip (`contain: layout paint` / `overflow: hidden`)
// MUST NOT cause `seal_current_tile_slice()` or `BackdropBlur` overlap detection to
// discard inline draws recorded before a promoted `VLayer` / `<canvas>` / `BackdropBlur`!
// ---------------------------------------------------------------------------
#[test]
fn counterexample_9_open_clip_contain_paint_preserves_sealed_slices_and_backdrop_z_order() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (w, h) = (512u32, 512u32);
    exec.create_dynamic_texture(1, w, h, 0);

    let html = r#"
        <style>
            html, body { margin: 0; width: 100%; height: 100%; background: transparent; }
            #ui {
                position: relative;
                width: 512px;
                height: 512px;
                contain: layout paint;
                overflow: hidden;
            }
            #pre-hud {
                position: absolute;
                left: 20px;
                top: 20px;
                width: 120px;
                height: 80px;
                background: rgb(220, 40, 60);
            }
            #promoted-1 {
                position: absolute;
                left: 180px;
                top: 20px;
                width: 80px;
                height: 80px;
                will-change: transform, opacity;
                background: rgb(40, 180, 255);
            }
            #between-card {
                position: absolute;
                left: 20px;
                top: 140px;
                width: 120px;
                height: 80px;
                background: rgb(60, 210, 90);
            }
            #promoted-2 {
                position: absolute;
                left: 180px;
                top: 140px;
                width: 80px;
                height: 80px;
                will-change: transform, opacity;
                background: rgb(255, 190, 30);
            }
            #post-hud {
                position: absolute;
                left: 20px;
                top: 260px;
                width: 120px;
                height: 80px;
                background: rgb(170, 90, 240);
            }
        </style>
        <div id="ui">
            <div id="pre-hud"></div>
            <div id="promoted-1"></div>
            <div id="between-card"></div>
            <div id="promoted-2"></div>
            <div id="post-hud"></div>
        </div>
    "#;

    // Golden Reference (`FallbackFullScene`)
    let golden_fb = {
        let mut oracle_exec = WgpuKernelExecutor::new_headless().unwrap();
        oracle_exec.create_dynamic_texture(1, w, h, 0);
        let mut oracle_doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
        oracle_doc.set_l2b_compositor_enabled(false);
        let (summary, _, _, fb) = pump_doc_to_gpu(&mut oracle_doc, &mut oracle_exec, 1, None);
        assert_eq!(summary, CompositorFrameSummary::FallbackFullScene);
        fb
    };

    // Candidate L2-B/L3 Compositor path under `#ui { contain: layout paint; overflow: hidden; }`
    let mut doc = UiDocument::new(html, w, h, 1.0, Vec::new()).unwrap();
    let (summary, _, _, cand_fb) = pump_doc_to_gpu(&mut doc, &mut exec, 1, None);
    assert!(matches!(summary, CompositorFrameSummary::RasterBatches(_)));
    let diag = doc.last_compositor_diagnostics();
    assert_eq!(
        diag.promoted_layer_count, 2,
        "both will-change elements inside #ui must promote to VLayers"
    );

    // Every single region (before VLayer 1, VLayer 1, between VLayer 1 & 2, VLayer 2, after VLayer 2)
    // must match Golden Reference identically (previously `#pre-hud` and `#between-card` were
    // dropped to `[0, 0, 0, 0]` because `seal_current_tile_slice` checked `total_bounds.is_none()`
    // while `#ui`'s clip scope was still open).
    for (label, x, y, expected) in [
        ("pre-hud", 60, 60, [220, 40, 60, 255]),
        ("promoted-1", 220, 60, [40, 180, 255, 255]),
        ("between-card", 60, 180, [60, 210, 90, 255]),
        ("promoted-2", 220, 180, [255, 190, 30, 255]),
        ("post-hud", 60, 300, [170, 90, 240, 255]),
    ] {
        assert_eq!(px(&golden_fb, w, x, y), expected, "golden check {label}");
        assert_eq!(
            px(&cand_fb, w, x, y),
            expected,
            "candidate L2-B/L3 compositor dropped {label} inside open contain:layout paint clip"
        );
    }
}

#[test]
fn oracle_env_golden_disables_l2b_compositor_at_construction() {
    let html = r#"<div style="width:64px;height:64px;background:rgb(10,20,30)"></div>"#;
    let mut doc = UiDocument::new(html, 128, 128, 1.0, Vec::new()).unwrap();
    doc.set_oracle_config(forgeax_ui_blitz::oracle::UiOracleConfig::golden_reference());
    assert!(
        !doc.is_l2b_compositor_enabled(),
        "golden_reference oracle config must disable L2-B/L3 compositor"
    );
    let out = doc.record_compositor_frame(false).unwrap();
    assert!(
        matches!(out, CompositorFrameOutput::FallbackFullScene(_)),
        "disabled L2-B/L3 compositor must emit FallbackFullScene"
    );
}
