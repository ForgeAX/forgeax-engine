use super::*;
use vello_common::color::{AlphaColor, Srgb};
use vello_common::filter_effects::{EdgeMode, Filter, FilterGraph, FilterPrimitive};
use vello_common::kurbo::{BezPath, Rect, Shape};
use vello_common::peniko::BlendMode;

fn make_backdrop_ui(
    exec: &mut WgpuKernelExecutor,
    tex_id: u32,
    w: u32,
    h: u32,
) -> PendingVelloGpuUi {
    let mut pool = exec.init_vello_gpu_pool(w, h, 1);
    let (mut scene, resources) = pool.pop().expect("pool slot");
    let clip_rect = Rect::new(0.0, 0.0, w as f64, h as f64);
    let clip_path: BezPath = clip_rect.to_path(0.1);
    let backdrop_filter = Filter::from_primitive(FilterPrimitive::GaussianBlur {
        std_deviation: 2.0,
        edge_mode: EdgeMode::Duplicate,
    });
    let _ = FilterGraph::new;
    scene.push_backdrop_layer(
        &clip_path,
        BlendMode::default(),
        1.0,
        None,
        backdrop_filter,
    );
    scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 255, 255, 64));
    scene.fill_rect(&clip_rect);
    scene.pop_layer();
    scene.prepend_backdrop_image(vello_gpu::FRAME_BACKDROP_TEXTURE);
    assert!(scene.has_backdrop_filter());
    let (recycle_tx, _recycle_rx) = std::sync::mpsc::channel();
    PendingVelloGpuUi {
        tex_id,
        width: w,
        height: h,
        reallocated: false,
        scene,
        resources,
        ext_images: Vec::new(),
        canvas_textures: Vec::new(),
        backdrop_blur_rects: Vec::new(),
        recycle_tx,
    }
}

fn make_source_tex(
    device: &wgpu::Device,
    w: u32,
    h: u32,
    usage: wgpu::TextureUsages,
) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: Some("test.backdrop.src"),
        size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage,
        view_formats: &[],
    })
}

fn run_pass(
    exec: &mut WgpuKernelExecutor,
    tex_id: u32,
    source: Option<wgpu::Texture>,
) -> bool {
    let mut encoder = exec
        .device
        .create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("test.ui") });
    let ran = exec
        .encode_native_ui_pass(&mut encoder, tex_id, source)
        .expect("encode_native_ui_pass");
    exec.queue.submit(std::iter::once(encoder.finish()));
    ran
}

#[test]
fn native_ui_pass_always_rasterizes_when_ui_is_dirty() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let tex_id = 1;
    exec.create_dynamic_texture(tex_id, 64, 64, 0);

    let ui1 = make_backdrop_ui(&mut exec, tex_id, 64, 64);
    exec.queue_vello_gpu_ui(ui1);
    assert!(run_pass(&mut exec, tex_id, None));
    assert_eq!(exec.vello_ui_raster_count, 1);

    let ui2 = make_backdrop_ui(&mut exec, tex_id, 64, 64);
    exec.queue_vello_gpu_ui(ui2);
    assert!(run_pass(&mut exec, tex_id, None));
    assert_eq!(exec.vello_ui_raster_count, 2);
}

#[test]
fn native_ui_pass_skips_when_clean_without_matching_backdrop() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let tex_id = 1;
    exec.create_dynamic_texture(tex_id, 64, 64, 0);

    let ui = make_backdrop_ui(&mut exec, tex_id, 64, 64);
    exec.queue_vello_gpu_ui(ui);

    // First dirty pass with mismatched-resolution 3D source (mobile 950x436 vs UI 2772x1272)
    let mismatched = make_source_tex(
        &exec.device,
        32,
        32,
        wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::RENDER_ATTACHMENT,
    );
    assert!(run_pass(&mut exec, tex_id, Some(mismatched.clone())));
    assert_eq!(exec.vello_ui_raster_count, 1);
    assert!(exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);

    // Subsequent clean passes with mismatched size, None, or non-COPY_SRC must all skip
    assert!(!run_pass(&mut exec, tex_id, Some(mismatched)));
    assert!(!run_pass(&mut exec, tex_id, None));
    let no_copy_src =
        make_source_tex(&exec.device, 64, 64, wgpu::TextureUsages::RENDER_ATTACHMENT);
    assert!(!run_pass(&mut exec, tex_id, Some(no_copy_src)));
    assert_eq!(exec.vello_ui_raster_count, 1);
}

#[test]
fn native_ui_pass_updates_when_clean_with_matching_live_backdrop() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let tex_id = 1;
    exec.create_dynamic_texture(tex_id, 64, 64, 0);

    let ui = make_backdrop_ui(&mut exec, tex_id, 64, 64);
    exec.queue_vello_gpu_ui(ui);

    let live = make_source_tex(
        &exec.device,
        64,
        64,
        wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::RENDER_ATTACHMENT,
    );
    assert!(run_pass(&mut exec, tex_id, Some(live.clone())));
    assert_eq!(exec.vello_ui_raster_count, 1);
    assert!(!exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);

    // Clean UI + matching live backdrop (desktop frosted glass) MUST keep re-rasterizing
    assert!(run_pass(&mut exec, tex_id, Some(live)));
    assert_eq!(exec.vello_ui_raster_count, 2);
    assert!(!exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);

    // Dropping back to no matching backdrop re-rasterizes once to clear stale backdrop, then skips
    assert!(run_pass(&mut exec, tex_id, None));
    assert_eq!(exec.vello_ui_raster_count, 3);
    assert!(exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);
    assert!(!run_pass(&mut exec, tex_id, None));
    assert_eq!(exec.vello_ui_raster_count, 3);
}

fn make_custom_backdrop_ui(
    exec: &mut WgpuKernelExecutor,
    tex_id: u32,
    w: u32,
    h: u32,
    build: impl FnOnce(&mut vello_gpu::Scene),
) -> PendingVelloGpuUi {
    let mut pool = exec.init_vello_gpu_pool(w, h, 1);
    let (mut scene, resources) = pool.pop().expect("pool slot");
    build(&mut scene);
    scene.prepend_backdrop_image(vello_gpu::FRAME_BACKDROP_TEXTURE);
    assert!(scene.has_backdrop_filter());
    let (recycle_tx, _recycle_rx) = std::sync::mpsc::channel();
    PendingVelloGpuUi {
        tex_id,
        width: w,
        height: h,
        reallocated: false,
        scene,
        resources,
        ext_images: Vec::new(),
        canvas_textures: Vec::new(),
        backdrop_blur_rects: Vec::new(),
        recycle_tx,
    }
}

fn push_hud_backdrop_box(scene: &mut vello_gpu::Scene, rect: Rect, filter: Filter) {
    let clip_path: BezPath = rect.to_path(0.1);
    scene.push_clip_path(&clip_path);
    scene.push_backdrop_layer(&clip_path, BlendMode::default(), 1.0, None, filter);
    scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 255, 255, 80));
    scene.fill_rect(&rect);
    scene.pop_layer();
    scene.pop_clip();
}

#[test]
fn empty_backdrop_elides_floating_blur_and_preserves_live_desktop_blur() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let tex_id = 1;
    exec.create_dynamic_texture(tex_id, 128, 128, 0);

    let build_buttons = |scene: &mut vello_gpu::Scene| {
        let blur = || {
            Filter::from_primitive(FilterPrimitive::GaussianBlur {
                std_deviation: 6.0,
                edge_mode: EdgeMode::Duplicate,
            })
        };
        push_hud_backdrop_box(scene, Rect::new(4.0, 4.0, 28.0, 28.0), blur());
        push_hud_backdrop_box(scene, Rect::new(96.0, 96.0, 120.0, 120.0), blur());
    };

    // 1. Mobile mismatched/absent 3D backdrop -> backdrop_is_empty=true -> 0 blur filter ops
    let ui_mobile = make_custom_backdrop_ui(&mut exec, tex_id, 128, 128, build_buttons);
    exec.queue_vello_gpu_ui(ui_mobile);
    assert!(run_pass(&mut exec, tex_id, None));
    assert!(exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);
    assert_eq!(
        exec.vello_gpu_host.as_ref().unwrap().renderer.last_scheduled_filter_op_count(),
        0,
        "floating HUD buttons over empty transparent backdrop must skip blur filter ops"
    );

    // 2. Desktop matching live 3D backdrop -> backdrop_is_empty=false -> both blur ops run
    let live = make_source_tex(
        &exec.device,
        128,
        128,
        wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::RENDER_ATTACHMENT,
    );
    let ui_desktop = make_custom_backdrop_ui(&mut exec, tex_id, 128, 128, build_buttons);
    exec.queue_vello_gpu_ui(ui_desktop);
    assert!(run_pass(&mut exec, tex_id, Some(live)));
    assert!(!exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);
    assert_eq!(
        exec.vello_gpu_host.as_ref().unwrap().renderer.last_scheduled_filter_op_count(),
        2,
        "desktop live backdrop must still schedule both blur filter ops"
    );
}

#[test]
fn empty_backdrop_preserves_blur_for_overlapping_ui_layers_and_skips_disjoint_sibling() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let tex_id = 1;
    exec.create_dynamic_texture(tex_id, 128, 128, 0);

    let ui = make_custom_backdrop_ui(&mut exec, tex_id, 128, 128, |scene| {
        // Prior UI panel in top-left quadrant
        scene.set_paint(AlphaColor::<Srgb>::from_rgba8(20, 80, 220, 255));
        scene.fill_rect(&Rect::new(0.0, 0.0, 48.0, 48.0));
        let blur = || {
            Filter::from_primitive(FilterPrimitive::GaussianBlur {
                std_deviation: 4.0,
                edge_mode: EdgeMode::Duplicate,
            })
        };
        // Modal overlapping prior UI panel -> MUST blur
        push_hud_backdrop_box(scene, Rect::new(16.0, 16.0, 56.0, 56.0), blur());
        // Disjoint HUD button in bottom-right -> MUST skip blur
        push_hud_backdrop_box(scene, Rect::new(96.0, 96.0, 124.0, 124.0), blur());
    });
    exec.queue_vello_gpu_ui(ui);
    assert!(run_pass(&mut exec, tex_id, None));
    assert!(exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);
    assert_eq!(
        exec.vello_gpu_host.as_ref().unwrap().renderer.last_scheduled_filter_op_count(),
        1,
        "only the UI-over-UI overlapping modal should run a backdrop blur pass"
    );
}

#[test]
fn empty_backdrop_preserves_non_zero_preserving_filters() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let tex_id = 1;
    exec.create_dynamic_texture(tex_id, 128, 128, 0);

    let filters = [
        Filter::from_primitive(FilterPrimitive::Flood {
            color: AlphaColor::<Srgb>::from_rgba8(255, 0, 0, 255),
        }),
        Filter::from_primitive(FilterPrimitive::ColorMatrix {
            matrix: [
                -1.0, 0.0, 0.0, 0.0, 1.0, //
                0.0, -1.0, 0.0, 0.0, 1.0, //
                0.0, 0.0, -1.0, 0.0, 1.0, //
                0.0, 0.0, 0.0, 1.0, 0.0, //
            ],
        }),
    ];

    for filter in filters {
        let ui = make_custom_backdrop_ui(&mut exec, tex_id, 128, 128, |scene| {
            push_hud_backdrop_box(scene, Rect::new(16.0, 16.0, 48.0, 48.0), filter);
        });
        exec.queue_vello_gpu_ui(ui);
        assert!(run_pass(&mut exec, tex_id, None));
        assert!(exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);
        assert_eq!(
            exec.vello_gpu_host.as_ref().unwrap().renderer.last_scheduled_filter_op_count(),
            1,
            "non-zero-preserving backdrop filter must never be elided"
        );
    }
}

#[test]
fn decoupled_backdrop_blur_skips_vello_re_raster_and_blurs_rounded_rect() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let w = 64u32;
    let h = 64u32;
    let tex_id = 1;
    exec.create_dynamic_texture(tex_id, w, h, 0);

    // Build a 64x64 source texture: left half solid red, right half solid blue.
    let source = make_source_tex(
        &exec.device,
        w,
        h,
        wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_SRC
            | wgpu::TextureUsages::COPY_DST,
    );
    let mut init_pixels = vec![0u8; (w * h * 4) as usize];
    for y in 0..h {
        for x in 0..w {
            let off = ((y * w + x) * 4) as usize;
            if x < w / 2 {
                init_pixels[off..off + 4].copy_from_slice(&[255, 0, 0, 255]);
            } else {
                init_pixels[off..off + 4].copy_from_slice(&[0, 0, 255, 255]);
            }
        }
    }
    exec.queue.write_texture(
        source.as_image_copy(),
        &init_pixels,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(w * 4),
            rows_per_image: Some(h),
        },
        wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
    );

    let mut pool = exec.init_vello_gpu_pool(w, h, 1);
    let (mut scene, resources) = pool.pop().expect("pool slot");
    scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 255, 255, 48));
    scene.fill_rect(&Rect::new(16.0, 16.0, 48.0, 48.0));
    assert!(!scene.has_backdrop_filter());
    let (recycle_tx, _recycle_rx) = std::sync::mpsc::channel();
    exec.queue_vello_gpu_ui(PendingVelloGpuUi {
        tex_id,
        width: w,
        height: h,
        reallocated: false,
        scene,
        resources,
        ext_images: Vec::new(),
        canvas_textures: Vec::new(),
        backdrop_blur_rects: vec![crate::ui_backdrop_blur::UiBackdropBlurRect {
            x0: 16.0,
            y0: 16.0,
            x1: 48.0,
            y1: 48.0,
            clip_x0: 16.0,
            clip_y0: 16.0,
            clip_x1: 48.0,
            clip_y1: 48.0,
            radii: [10.0, 10.0, 10.0, 10.0],
            std_deviation: 6.0,
            opacity: 1.0,
            color_matrix_rows: [
                [1.0, 0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0, 1.0, 0.0],
            ],
        }],
        recycle_tx,
    });

    // 10 consecutive frames with static UI must rasterize Vello ONLY ONCE while live-blurring.
    for _ in 0..10 {
        exec.queue.write_texture(
            source.as_image_copy(),
            &init_pixels,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(w * 4),
                rows_per_image: Some(h),
            },
            wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        assert!(run_pass(&mut exec, tex_id, Some(source.clone())));
    }
    assert_eq!(
        exec.vello_ui_raster_count, 1,
        "static UI with decoupled backdrop-filter must rasterize Vello only once across 10 frames"
    );

    // Read back the blurred target texture and verify pixel fidelity.
    let bytes_per_row = 256u32;
    let readback = exec.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test.backdrop.readback"),
        size: u64::from(bytes_per_row * h),
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = exec.device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("test.backdrop.copy"),
    });
    enc.copy_texture_to_buffer(
        source.as_image_copy(),
        wgpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(bytes_per_row),
                rows_per_image: Some(h),
            },
        },
        wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
    );
    exec.queue.submit(std::iter::once(enc.finish()));
    let slice = readback.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |res| {
        let _ = tx.send(res);
    });
    let _ = exec.device.poll(wgpu::PollType::wait_indefinitely());
    rx.recv().unwrap().unwrap();
    let data = slice.get_mapped_range().unwrap();
    let px = |x: u32, y: u32| -> [u8; 4] {
        let off = (y * bytes_per_row + x * 4) as usize;
        [data[off], data[off + 1], data[off + 2], data[off + 3]]
    };
    // Outside rect stays sharp.
    assert_eq!(px(4, 4), [255, 0, 0, 255]);
    assert_eq!(px(60, 4), [0, 0, 255, 255]);
    // Center seam inside rounded rect is smoothly blurred into purple.
    let seam = px(32, 32);
    assert!(
        seam[0] > 70 && seam[2] > 70 && seam[0] < 200 && seam[2] < 200,
        "expected blurred seam pixel at (32, 32), got {seam:?}"
    );
    // Outside the rounded corner radius (17, 17) stays pure unblurred red.
    let outer_corner = px(17, 17);
    assert!(
        outer_corner[0] > 240 && outer_corner[2] < 15,
        "expected rounded-rect SDF clip to leave outer corner (17, 17) unblurred, got {outer_corner:?}"
    );
    drop(data);
    readback.unmap();
    readback.destroy();
}

#[test]
fn vello_gpu_mobile_render_settings_shrinks_image_atlas_pages() {
    let desktop = WgpuKernelExecutor::vello_gpu_render_settings_for_mobile(false);
    let mobile = WgpuKernelExecutor::vello_gpu_render_settings_for_mobile(true);
    assert_eq!(desktop.memory_settings.image_atlas_config.atlas_size, (4096, 4096));
    assert_eq!(mobile.memory_settings.image_atlas_config.atlas_size, (1024, 1024));
    assert_eq!(mobile.memory_settings.image_atlas_config.initial_atlas_count, 0);
    assert_eq!(mobile.memory_settings.image_atlas_config.max_atlases, 8);
    assert!(mobile.memory_settings.image_atlas_config.auto_grow);
}

#[test]
fn trim_pool_textures_reclaims_vello_transient_layers_and_rerenders_cleanly() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let tex_id = 7;
    let w = 1024u32;
    let h = 1024u32;
    exec.create_dynamic_texture(tex_id, w, h, 0);

    // Allocate two scene/resources slots from ONE `vello_gpu_host` so the post-trim render
    // exercises the exact same trimmed `vello_gpu::Renderer` instance (not a newly initialized one).
    let mut pool = exec.init_vello_gpu_pool(w, h, 2);
    let build_ui = |mut scene: vello_gpu::Scene, resources: vello_gpu::Resources| {
        let clip_rect = Rect::new(0.0, 0.0, w as f64, h as f64);
        let clip_path: BezPath = clip_rect.to_path(0.1);
        let backdrop_filter = Filter::from_primitive(FilterPrimitive::GaussianBlur {
            std_deviation: 2.0,
            edge_mode: EdgeMode::Duplicate,
        });
        scene.push_backdrop_layer(
            &clip_path,
            BlendMode::default(),
            1.0,
            None,
            backdrop_filter,
        );
        let grad = vello_common::peniko::Gradient::new_linear((0.0, 0.0), (w as f32, h as f32))
            .with_stops([
                AlphaColor::<Srgb>::from_rgba8(255, 64, 32, 200),
                AlphaColor::<Srgb>::from_rgba8(32, 128, 255, 200),
            ]);
        scene.set_paint(grad);
        scene.fill_rect(&clip_rect);
        scene.pop_layer();
        scene.prepend_backdrop_image(vello_gpu::FRAME_BACKDROP_TEXTURE);
        let (recycle_tx, _recycle_rx) = std::sync::mpsc::channel();
        PendingVelloGpuUi {
            tex_id,
            width: w,
            height: h,
            reallocated: false,
            scene,
            resources,
            ext_images: Vec::new(),
            canvas_textures: Vec::new(),
            backdrop_blur_rects: Vec::new(),
            recycle_tx,
        }
    };

    // Render a gradient + filtered UI scene larger than min_texture_size (512x512) so vello_gpu
    // populates encoded_paints_data, filter_data, 1024x1024 layer/scratch textures, and arenas.
    let (scene1, res1) = pool.pop().expect("pool slot 1");
    exec.queue_vello_gpu_ui(build_ui(scene1, res1));
    let live = make_source_tex(
        &exec.device,
        w,
        h,
        wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::RENDER_ATTACHMENT,
    );
    assert!(run_pass(&mut exec, tex_id, Some(live.clone())));
    let before_vello_bytes = exec.vello_gpu_memory_bytes();
    let before_renderer_bytes = exec
        .vello_gpu_host
        .as_ref()
        .unwrap()
        .renderer
        .gpu_memory_bytes();
    assert!(
        before_renderer_bytes >= 4 * 1024 * 1024,
        "expected >=4 MiB transient vello_gpu layers/scratch before trim, got {before_renderer_bytes}"
    );

    let _ = exec.trim_pool_textures();
    let after_vello_bytes = exec.vello_gpu_memory_bytes();
    let after_renderer_bytes = exec
        .vello_gpu_host
        .as_ref()
        .unwrap()
        .renderer
        .gpu_memory_bytes();
    assert!(
        after_renderer_bytes < before_renderer_bytes,
        "trim_pool_textures must release vello_gpu layer/scratch textures & arenas: before={before_renderer_bytes} after={after_renderer_bytes}"
    );
    assert!(
        after_vello_bytes < before_vello_bytes,
        "vello_gpu_memory_bytes must decrease after trim: before={before_vello_bytes} after={after_vello_bytes}"
    );

    // Subsequent UI render on the SAME trimmed `vello_gpu::Renderer` with encoded paints (gradient
    // + backdrop image) AND filter data (GaussianBlur) must resize staging buffers and succeed.
    let (scene2, res2) = pool.pop().expect("pool slot 2");
    exec.queue_vello_gpu_ui(build_ui(scene2, res2));
    assert!(run_pass(&mut exec, tex_id, Some(live)));
    exec.poll_device_sync();
}
