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
        .encode_native_ui_pass(&mut encoder, tex_id, source, None)
        .expect("encode_native_ui_pass");
    exec.queue.submit(std::iter::once(encoder.finish()));
    ran
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[test]
fn vello_chunk_budget_tracks_pending_ui_across_frames() {
    // Batches retain the same encoder boundaries without timing a device wait.
    fn command_buffers(exec: &mut WgpuKernelExecutor, passes: u32) -> usize {
        let mut commands = Vec::new();
        for label in 1..=passes {
            commands.extend([
                (2 << 16) | u32::from(PHYS_BEGIN_COMPUTE_PASS),
                label,
                (1 << 16) | u32::from(PHYS_END_COMPUTE_PASS),
            ]);
        }
        exec.begin_frame_batch();
        assert_eq!(exec.execute_physical_stream(&commands, &[]).unwrap(), passes);
        let count = exec.frame_batch.command_buffers.len();
        exec.end_frame_batch();
        count
    }

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let limit =
        executor_dispatch::encoder_op_limit(false, exec.backend_name.eq_ignore_ascii_case("metal"));
    // A queued Vello scene accounts for 32 encoder operations, even when clearing.
    let with_ui = limit - 32;
    for (passes, expected) in [(with_ui - 1, 1), (with_ui, 1), (limit - 1, 1), (limit, 2)] {
        assert_eq!(command_buffers(&mut exec, passes), expected, "{passes} passes");
    }

    let tex_id = 1;
    exec.create_dynamic_texture(tex_id, 16, 16, 0);
    let (mut scene, resources) = exec.init_vello_gpu_pool(16, 16, 1).pop().unwrap();
    scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 0, 0, 255));
    scene.fill_rect(&Rect::new(0.0, 0.0, 16.0, 16.0));
    let (recycle_tx, recycled) = std::sync::mpsc::channel();
    let queue = |exec: &mut WgpuKernelExecutor, scene, resources| {
        exec.queue_vello_gpu_ui(PendingVelloGpuUi {
            tex_id,
            width: 16,
            height: 16,
            reallocated: false,
            scene,
            resources,
            ext_images: Vec::new(),
            canvas_textures: Vec::new(),
            backdrop_blur_rects: Vec::new(),
            recycle_tx: recycle_tx.clone(),
        });
    };
    queue(&mut exec, scene, resources);
    assert_eq!(command_buffers(&mut exec, with_ui), 2);
    let (mut scene, resources) = recycled.try_recv().unwrap();
    assert_eq!(command_buffers(&mut exec, with_ui), 1);
    assert_eq!(exec.vello_ui_raster_count(), 1);
    let pixels = readback_rgba8_tex(&exec, &exec.dynamic_textures[&tex_id].texture, 16, 16);
    assert_eq!(&pixels[..4], &[255, 0, 0, 255]);

    // A queued scene with no shapes still clears the previous contents.
    scene.reset();
    queue(&mut exec, scene, resources);
    assert_eq!(command_buffers(&mut exec, with_ui), 2);
    assert_eq!(exec.vello_ui_raster_count(), 2);
    let pixels = readback_rgba8_tex(&exec, &exec.dynamic_textures[&tex_id].texture, 16, 16);
    assert!(pixels.iter().all(|&byte| byte == 0));
}

#[test]
fn vello_recording_slots_do_not_allocate_render_target_depth() {
    let mut exec = WgpuKernelExecutor::new_headless().expect("headless wgpu adapter");
    for (w, h) in [(1024, 640), (192, 256), (640, 1024)] {
        let slots = exec.init_vello_gpu_pool(w, h, 3);
        let renderer = &exec.vello_gpu_host.as_ref().unwrap().renderer;
        assert_eq!(exec.vello_gpu_memory_bytes(), renderer.gpu_memory_bytes());
        assert_eq!(exec.estimated_ui_vram_bytes(), renderer.gpu_memory_bytes());
        drop(slots);
    }
}

#[test]
fn vello_ui_estimate_tracks_full_surface_resize_trim_and_repaint() {
    let mut exec = WgpuKernelExecutor::new_headless().expect("headless wgpu adapter");
    let id = 4;
    exec.create_dynamic_texture(id, 1, 1, 0);
    for (w, h) in [(128, 96), (128, 96), (96, 128)] {
        let ui = make_backdrop_ui(&mut exec, id, w, h);
        exec.queue_vello_gpu_ui(ui);
        assert!(run_pass(&mut exec, id, None));
        let host = exec.vello_gpu_host.as_ref().unwrap();
        let depth_bytes = u64::from(w) * u64::from(h) * 4;
        let backdrop_bytes = host.backdrop.as_ref().map_or(0, |t| {
            u64::from(t.width()) * u64::from(t.height()) * 4
        });
        let renderer_bytes = host.renderer.gpu_memory_bytes();
        assert_eq!(
            exec.estimated_ui_vram_bytes(),
            renderer_bytes + depth_bytes + backdrop_bytes + u64::from(w) * u64::from(h) * 4
        );
    }

    exec.trim_pool_textures();
    let host = exec.vello_gpu_host.as_ref().unwrap();
    assert_eq!(exec.vello_gpu_memory_bytes(), host.renderer.gpu_memory_bytes());
    let ui = make_backdrop_ui(&mut exec, id, 96, 128);
    exec.queue_vello_gpu_ui(ui);
    assert!(run_pass(&mut exec, id, None));
    let (width, height, rgba) = exec.readback_dynamic_texture_rgba8(id).expect("readback");
    assert_eq!((width, height), (96, 128));
    assert!(rgba.chunks_exact(4).any(|p| p[3] != 0));
}

#[test]
fn vello_compositor_retires_full_scene_storage_after_early_or_retained_encoding() {
    use crate::ui_compositor::{UiCompositorPlan, UiPropertyTrees};
    let mut exec = WgpuKernelExecutor::new_headless().expect("headless wgpu adapter");
    let (id, w, h) = (8, 128, 96);
    exec.create_dynamic_texture(id, 1, 1, 0);
    let plan = || UiCompositorPlan {
        ui_width: w,
        ui_height: h,
        compositor_epoch: 1,
        scale_bits: 1.0f64.to_bits(),
        full_invalidate: true,
        trees: UiPropertyTrees::new_with_roots(w, h),
        ops: Vec::new(),
        active_tiles: Vec::new(),
        active_vector_layers: Vec::new(),
    };
    for early in [true, false] {
        let mut ui = make_backdrop_ui(&mut exec, id, w, h);
        if early {
            ui.scene.reset();
            ui.scene.fill_rect(&Rect::new(0.0, 0.0, 32.0, 24.0));
        }
        exec.queue_vello_gpu_ui(ui);
        if early {
            let mut encoder = exec.device.create_command_encoder(&Default::default());
            exec.encode_pending_vello_ui(&mut encoder).unwrap();
            exec.queue.submit([encoder.finish()]);
            assert!(exec.retained_vello_ui.is_none());
        } else {
            assert!(run_pass(&mut exec, id, None));
        }
        let other = id + 1;
        exec.create_dynamic_texture(other, 1, 1, 0);
        exec.queue_vello_compositor_only_update(other, plan());
        exec.destroy_dynamic_texture(other);
        assert!(exec.vello_gpu_host.as_ref().unwrap().depth.is_some());
        assert_eq!(exec.dynamic_textures[&id].width, w);
        exec.queue_vello_compositor_only_update(id, plan());
        let host = exec.vello_gpu_host.as_ref().unwrap();
        assert!(host.depth.is_none() && host.backdrop.is_none());
        let reserved = &exec.dynamic_textures[&id];
        assert_eq!((reserved.width, reserved.height), (1, 1));

        // Standalone readback still needs an actual target. Further property updates keep it.
        run_pass(&mut exec, id, None);
        let standalone = exec.dynamic_textures[&id].texture.clone();
        exec.queue_vello_compositor_only_update(id, plan());
        assert_eq!(exec.dynamic_textures[&id].texture, standalone);
        let (rw, rh, rgba) = exec.readback_dynamic_texture_rgba8(id).expect("empty layers");
        assert_eq!((rw, rh), (w, h));
        assert!(rgba.iter().all(|&v| v == 0));
    }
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

fn readback_rgba8_tex(
    exec: &WgpuKernelExecutor,
    tex: &wgpu::Texture,
    w: u32,
    h: u32,
) -> Vec<u8> {
    let bpr = (w * 4).div_ceil(256) * 256;
    let readback = exec.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test.vello.readback"),
        size: u64::from(bpr * h),
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = exec.device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("test.vello.readback.enc"),
    });
    enc.copy_texture_to_buffer(
        tex.as_image_copy(),
        wgpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(bpr),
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
    let mut out = Vec::with_capacity((w * h * 4) as usize);
    for y in 0..h {
        let start = (y * bpr) as usize;
        out.extend_from_slice(&data[start..start + (w * 4) as usize]);
    }
    drop(data);
    readback.unmap();
    readback.destroy();
    out
}

fn load_test_cjk_and_latin_fonts() -> (
    vello_common::peniko::FontData,
    vello_common::peniko::FontData,
) {
    let cjk_bytes = include_bytes!(
        "../../../../../../packages/modeling/src/__tests__/fixtures/NotoSansSC-Bold-subset.ttf"
    );
    let latin_bytes = include_bytes!(
        "../../../../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
    );
    let cjk = vello_common::peniko::FontData::new(
        vello_common::peniko::Blob::new(std::sync::Arc::new(cjk_bytes.to_vec())),
        0,
    );
    let latin = vello_common::peniko::FontData::new(
        vello_common::peniko::Blob::new(std::sync::Arc::new(latin_bytes.to_vec())),
        0,
    );
    (cjk, latin)
}

#[allow(clippy::too_many_arguments)]
fn draw_mixed_cjk_latin_frame(
    scene: &mut vello_gpu::Scene,
    resources: &mut vello_gpu::Resources,
    cjk_font: &vello_common::peniko::FontData,
    latin_font: &vello_common::peniko::FontData,
    cjk_ids: &[u32],
    latin_ids: &[u32],
    stroke_gid: u32,
    force_atlas_override: Option<bool>,
) {
    scene.reset();

    // Row 1: CJK multi-size (28px + 18px) with solid tinting
    scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 240, 200, 255));
    let cjk_run_large = scene.glyph_run(resources, cjk_font).font_size(28.0);
    let cjk_run_large = match force_atlas_override {
        Some(flag) => cjk_run_large.atlas_cache(flag),
        None => cjk_run_large,
    };
    let _ = cjk_run_large.fill_glyphs(cjk_ids.iter().enumerate().map(|(i, &id)| {
        vello_gpu::Glyph {
            id,
            x: 8.0 + (i as f32) * 32.0,
            y: 34.0,
        }
    }));

    // Row 2: Latin hinted multi-size (16px + 24px)
    scene.set_paint(AlphaColor::<Srgb>::from_rgba8(120, 220, 255, 255));
    let latin_run = scene
        .glyph_run(resources, latin_font)
        .font_size(22.0)
        .hint(true);
    let latin_run = match force_atlas_override {
        Some(flag) => latin_run.atlas_cache(flag),
        None => latin_run,
    };
    let _ = latin_run.fill_glyphs(latin_ids.iter().enumerate().map(|(i, &id)| {
        vello_gpu::Glyph {
            id,
            x: 8.0 + (i as f32) * 20.0,
            y: 66.0,
        }
    }));

    // Row 3: Stroked glyph outline + small CJK caption (14px)
    scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 110, 140, 255));
    scene.set_stroke(vello_common::kurbo::Stroke::new(1.75));
    let stroke_run = scene.glyph_run(resources, cjk_font).font_size(30.0);
    let stroke_run = match force_atlas_override {
        Some(flag) => stroke_run.atlas_cache(flag),
        None => stroke_run,
    };
    let _ = stroke_run.stroke_glyphs(std::iter::once(vello_gpu::Glyph {
        id: stroke_gid,
        x: 12.0,
        y: 108.0,
    }));

    scene.set_paint(AlphaColor::<Srgb>::from_rgba8(180, 255, 180, 255));
    let small_run = scene.glyph_run(resources, cjk_font).font_size(14.0);
    let small_run = match force_atlas_override {
        Some(flag) => small_run.atlas_cache(flag),
        None => small_run,
    };
    let _ = small_run.fill_glyphs(cjk_ids.iter().take(4).enumerate().map(|(i, &id)| {
        vello_gpu::Glyph {
            id,
            x: 56.0 + (i as f32) * 18.0,
            y: 104.0,
        }
    }));
}

#[test]
fn vello_3slot_single_authority_atlas_cjk_latin_multisz_stroke_zero_collision() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (cjk_font, latin_font) = load_test_cjk_and_latin_fonts();
    let w = 192u32;
    let h = 128u32;
    let tex_id = 41;
    exec.create_dynamic_texture(tex_id, w, h, 0);

    let mut pool = exec.init_vello_gpu_pool(w, h, 3);
    assert_eq!(pool.len(), 3);
    // All 3 pooled slots MUST share the exact same single-authority Resources with atlas_cache(true).
    assert!(pool[0].1.atlas_cache_enabled());
    assert!(pool[0].1.ptr_eq(&pool[1].1));
    assert!(pool[1].1.ptr_eq(&pool[2].1));
    assert!(pool[0]
        .1
        .ptr_eq(&exec.vello_gpu_host.as_ref().unwrap().renderer.shared_resources()));
    let probe_res = pool[0].1.share();

    // Multi-frame sequence cycling through all 3 slots, revisiting Frame 0's exact glyphs on
    // Frame 3 (Slot 0) and Frame 7 after Slots 1 & 2 encoded disjoint CJK/Latin glyphs.
    let frames: [([u32; 4], [u32; 5], u32); 8] = [
        ([4, 9, 15, 21], [10, 22, 34, 46, 58], 7),
        ([25, 31, 37, 43], [60, 72, 84, 96, 108], 19),
        ([46, 48, 50, 52], [15, 29, 43, 57, 71], 33),
        ([4, 9, 15, 21], [10, 22, 34, 46, 58], 7), // Re-renders Frame 0 from GPU glyph atlas!
        ([11, 17, 23, 29], [20, 40, 60, 80, 100], 12),
        ([33, 39, 45, 51], [25, 45, 65, 85, 105], 28),
        ([25, 31, 37, 43], [60, 72, 84, 96, 108], 19), // Re-renders Frame 1 from GPU glyph atlas!
        ([4, 9, 15, 21], [10, 22, 34, 46, 58], 7),     // Steady-state 100% cache hit frame!
    ];

    let (recycle_tx, recycle_rx) = std::sync::mpsc::channel();
    let mut frame_outputs: Vec<Vec<u8>> = Vec::with_capacity(frames.len());
    for (cjk_ids, latin_ids, stroke_gid) in &frames {
        while let Ok(recycled) = recycle_rx.try_recv() {
            pool.insert(0, recycled);
        }
        let (mut scene, mut res) = pool.pop().expect("3-slot pool must supply slot");
        // Leave `force_atlas_override = None` to prove default `.glyph_run(...)` uses the
        // single-authority GPU glyph atlas automatically (just like `ui-blitz` does).
        draw_mixed_cjk_latin_frame(
            &mut scene,
            &mut res,
            &cjk_font,
            &latin_font,
            cjk_ids,
            latin_ids,
            *stroke_gid,
            None,
        );
        exec.queue_vello_gpu_ui(PendingVelloGpuUi {
            tex_id,
            width: w,
            height: h,
            reallocated: false,
            scene,
            resources: res,
            ext_images: Vec::new(),
            canvas_textures: Vec::new(),
            backdrop_blur_rects: Vec::new(),
            recycle_tx: recycle_tx.clone(),
        });
        assert!(run_pass(&mut exec, tex_id, None));
        let tex = &exec.dynamic_textures.get(&tex_id).unwrap().texture;
        frame_outputs.push(readback_rgba8_tex(&exec, tex, w, h));
    }

    let (atlas_pages, cached_entries, hits_before_last, misses_after_all) =
        probe_res.glyph_atlas_stats();
    assert!(
        atlas_pages >= 1 && cached_entries >= 20,
        "expected populated GPU glyph atlas, got pages={atlas_pages} entries={cached_entries}"
    );
    assert!(
        hits_before_last >= 25,
        "expected cross-frame glyph atlas cache hits across 3-slot pipeline, got hits={hits_before_last} misses={misses_after_all}"
    );

    // Frame 0 (initial atlas upload), Frame 3 (Slot 0 revisit after Slots 1 & 2 wrote to atlas),
    // and Frame 7 must be BIT-FOR-BIT IDENTICAL (0 slot collision! Baseline failed with max_diff=255).
    assert_eq!(
        frame_outputs[0], frame_outputs[3],
        "Frame 3 must match Frame 0 bit-for-bit without 3-slot atlas coordinate collision"
    );
    assert_eq!(
        frame_outputs[0], frame_outputs[7],
        "Frame 7 steady-state cached render must match Frame 0 bit-for-bit"
    );
    assert_eq!(
        frame_outputs[1], frame_outputs[6],
        "Frame 6 cached revisit must match Frame 1 bit-for-bit"
    );
    let non_zero_px = frame_outputs[0]
        .chunks_exact(4)
        .filter(|px| px[3] > 0)
        .count();
    assert!(
        non_zero_px > 250,
        "expected visible CJK + Latin + stroked glyph coverage, got non_zero_px={non_zero_px}"
    );
}

#[test]
fn vello_3slot_atlas_page_overflow_autogrow_and_lru_eviction_reuse_pixel_exact() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (cjk_font, latin_font) = load_test_cjk_and_latin_fonts();
    let w = 160u32;
    let h = 96u32;
    let tex_id = 42;
    exec.create_dynamic_texture(tex_id, w, h, 0);

    // Configure a compact 128x128 multi-page atlas (up to 6 pages, auto_grow=true) so ~35 large
    // 38px-44px CJK & Latin glyphs deterministically overflow Page 0 into Pages 1..3, then evict
    // and reuse Page 0 slots under aggressive LRU settings (`max_entry_age=4, eviction_frequency=1`).
    let mut settings = WgpuKernelExecutor::vello_gpu_render_settings_for_mobile(true);
    settings.memory_settings.image_atlas_config = vello_common::multi_atlas::AtlasConfig {
        initial_atlas_count: 0,
        max_atlases: 6,
        atlas_size: (128, 128),
        auto_grow: true,
        ..Default::default()
    };
    let mut pool = exec.init_vello_gpu_pool_with_settings(w, h, 3, settings);
    pool[0].1.set_glyph_cache_config(vello_gpu::GlyphCacheConfig {
        max_entry_age: 4,
        eviction_frequency: 1,
        max_cached_font_size: 128.0,
    });
    let mut probe_res = pool[0].1.share();
    let (recycle_tx, recycle_rx) = std::sync::mpsc::channel();

    let render_three_glyphs = |exec: &mut WgpuKernelExecutor,
                               pool: &mut Vec<(vello_gpu::Scene, vello_gpu::Resources)>,
                               font: &vello_common::peniko::FontData,
                               gids: [u32; 3],
                               size: f32|
     -> Vec<u8> {
        while let Ok(recycled) = recycle_rx.try_recv() {
            pool.insert(0, recycled);
        }
        let (mut scene, mut res) = pool.pop().expect("pool slot");
        scene.reset();
        scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 255, 255, 255));
        let _ = scene
            .glyph_run(&mut res, font)
            .font_size(size)
            .hint(false)
            .fill_glyphs(gids.iter().enumerate().map(|(i, &id)| vello_gpu::Glyph {
                id,
                x: 10.0 + (i as f32) * 46.0,
                y: 62.0,
            }));
        exec.queue_vello_gpu_ui(PendingVelloGpuUi {
            tex_id,
            width: w,
            height: h,
            reallocated: false,
            scene,
            resources: res,
            ext_images: Vec::new(),
            canvas_textures: Vec::new(),
            backdrop_blur_rects: Vec::new(),
            recycle_tx: recycle_tx.clone(),
        });
        assert!(run_pass(exec, tex_id, None));
        let tex = &exec.dynamic_textures.get(&tex_id).unwrap().texture;
        readback_rgba8_tex(exec, tex, w, h)
    };

    // Wave 1: Capture baseline pixels for target triplet `[5, 18, 31]`, then pack 36 large 42px
    // CJK glyphs across 12 pipelined frames to overflow Page 0 (128x128 fits ~9 glyphs at ~44x44)
    // and auto-grow across multiple atlas pages!
    let target_triplet = [5u32, 18, 31];
    let wave1_target_px = render_three_glyphs(&mut exec, &mut pool, &cjk_font, target_triplet, 40.0);

    // Burst 11 more frames (within max_entry_age/multi-page pressure) to force multi-page growth.
    // Pack 12 glyphs per frame across 3 frames so all 36 glyphs coexist simultaneously on GPU!
    for batch in 0..3u32 {
        while let Ok(recycled) = recycle_rx.try_recv() {
            pool.insert(0, recycled);
        }
        let (mut scene, mut res) = pool.pop().expect("pool slot");
        scene.reset();
        scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 255, 255, 255));
        let base = 3 + batch * 15;
        let _ = scene
            .glyph_run(&mut res, &cjk_font)
            .font_size(38.0)
            .hint(false)
            .fill_glyphs((0..15u32).map(|k| vello_gpu::Glyph {
                id: (base + k) % 53 + 1,
                x: 4.0 + ((k % 5) as f32) * 30.0,
                y: 30.0 + ((k / 5) as f32) * 30.0,
            }));
        exec.queue_vello_gpu_ui(PendingVelloGpuUi {
            tex_id,
            width: w,
            height: h,
            reallocated: false,
            scene,
            resources: res,
            ext_images: Vec::new(),
            canvas_textures: Vec::new(),
            backdrop_blur_rects: Vec::new(),
            recycle_tx: recycle_tx.clone(),
        });
        assert!(run_pass(&mut exec, tex_id, None));
    }

    let (pages_after_overflow, peak_entries, _, _) = probe_res.glyph_atlas_stats();
    let gpu_pages = exec
        .vello_gpu_host
        .as_ref()
        .unwrap()
        .renderer
        .gpu_atlas_page_count();
    assert!(
        pages_after_overflow >= 3 && gpu_pages >= 3,
        "128x128 page overflow must auto-grow to >=3 GPU atlas pages, got pages={pages_after_overflow} gpu_pages={gpu_pages} peak_entries={peak_entries}"
    );

    // Wave 2: Render 6 frames of small Latin glyphs so Wave 1's 38px-40px CJK entries exceed
    // `max_entry_age = 4` and are evicted + GPU scissor-cleared (`clear_atlas_region`).
    for step in 0..6u32 {
        let g = 10 + step * 3;
        let _ = render_three_glyphs(&mut exec, &mut pool, &latin_font, [g, g + 1, g + 2], 24.0);
    }
    let (_, entries_after_eviction, _, _) = probe_res.glyph_atlas_stats();
    assert!(
        entries_after_eviction < peak_entries,
        "LRU eviction must reclaim stale Wave 1 glyph slots: peak={peak_entries}, after={entries_after_eviction}"
    );

    // Wave 3: Allocate new Latin glyphs into the freshly evicted & cleared Page 0 slots, then
    // re-allocate and render the original CJK `target_triplet` and verify ZERO ghost bleed and
    // pixel-exact fidelity against `wave1_target_px`!
    let latin_reuse_triplet = [68u32, 79, 91];
    let latin_cached_px =
        render_three_glyphs(&mut exec, &mut pool, &latin_font, latin_reuse_triplet, 38.0);
    // Compare against uncached direct outline Golden Reference for `latin_reuse_triplet`:
    probe_res.set_atlas_cache_enabled(false);
    let latin_golden_px =
        render_three_glyphs(&mut exec, &mut pool, &latin_font, latin_reuse_triplet, 38.0);
    probe_res.set_atlas_cache_enabled(true);

    let max_latin_diff = latin_cached_px
        .iter()
        .zip(latin_golden_px.iter())
        .map(|(&a, &b)| a.abs_diff(b))
        .max()
        .unwrap_or(0);
    // Note: Atlas rasterization vs direct path rasterization can differ by <= 1-2 subpixel AA LSBs
    // at curved edges, whereas ghost bleed from an un-cleared evicted CJK glyph produces diff >= 180!
    assert!(
        max_latin_diff <= 4,
        "evicted atlas slot reuse must have zero stale glyph bleed (got max_latin_diff={max_latin_diff})"
    );

    let wave3_reinsert_cjk_px =
        render_three_glyphs(&mut exec, &mut pool, &cjk_font, target_triplet, 40.0);
    assert_eq!(
        wave1_target_px, wave3_reinsert_cjk_px,
        "re-inserted CJK glyphs after eviction & slot reuse must match Wave 1 bit-for-bit"
    );
}

#[test]
fn vello_retained_live_backdrop_and_concurrent_worker_3slot_pipeline_stay_glyph_safe() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let (cjk_font, latin_font) = load_test_cjk_and_latin_fonts();
    let w = 160u32;
    let h = 96u32;
    let tex_id = 43;
    exec.create_dynamic_texture(tex_id, w, h, 0);

    let mut pool = exec.init_vello_gpu_pool(w, h, 3);
    pool[0].1.set_glyph_cache_config(vello_gpu::GlyphCacheConfig {
        max_entry_age: 4,
        eviction_frequency: 1,
        max_cached_font_size: 128.0,
    });

    // Part A: Retained live-backdrop scene re-rasterized across 16 clean frames (4x `max_entry_age`)
    // without re-encoding `scene` MUST NOT self-evict its own glyph `ImageId`s.
    let (recycle_tx, recycle_rx) = std::sync::mpsc::channel();
    {
        let (mut scene, mut res) = pool.pop().expect("slot");
        scene.reset();
        let clip_rect = Rect::new(0.0, 0.0, w as f64, h as f64);
        let clip_path: BezPath = clip_rect.to_path(0.1);
        let backdrop_filter = Filter::from_primitive(FilterPrimitive::GaussianBlur {
            std_deviation: 2.0,
            edge_mode: EdgeMode::Duplicate,
        });
        scene.push_backdrop_layer(&clip_path, BlendMode::default(), 1.0, None, backdrop_filter);
        scene.set_paint(AlphaColor::<Srgb>::from_rgba8(20, 30, 50, 120));
        scene.fill_rect(&clip_rect);
        scene.pop_layer();
        scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 255, 255, 255));
        let _ = scene
            .glyph_run(&mut res, &cjk_font)
            .font_size(28.0)
            .fill_glyphs([6u32, 14, 22, 35].into_iter().enumerate().map(|(i, id)| {
                vello_gpu::Glyph {
                    id,
                    x: 8.0 + (i as f32) * 34.0,
                    y: 56.0,
                }
            }));
        scene.prepend_backdrop_image(vello_gpu::FRAME_BACKDROP_TEXTURE);
        exec.queue_vello_gpu_ui(PendingVelloGpuUi {
            tex_id,
            width: w,
            height: h,
            reallocated: false,
            scene,
            resources: res,
            ext_images: Vec::new(),
            canvas_textures: Vec::new(),
            backdrop_blur_rects: Vec::new(),
            recycle_tx: recycle_tx.clone(),
        });
    }
    let live = make_source_tex(
        &exec.device,
        w,
        h,
        wgpu::TextureUsages::COPY_SRC
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::RENDER_ATTACHMENT,
    );
    assert!(run_pass(&mut exec, tex_id, Some(live.clone())));
    let frame1_px = readback_rgba8_tex(
        &exec,
        &exec.dynamic_textures.get(&tex_id).unwrap().texture,
        w,
        h,
    );
    for _ in 1..16 {
        assert!(run_pass(&mut exec, tex_id, Some(live.clone())));
    }
    let frame16_px = readback_rgba8_tex(
        &exec,
        &exec.dynamic_textures.get(&tex_id).unwrap().texture,
        w,
        h,
    );
    assert_eq!(
        frame1_px, frame16_px,
        "16 consecutive retained live-backdrop re-renders must preserve glyph atlas entries intact"
    );

    // Part B: Concurrent background producer thread (`ui_raster_worker` model) encoding 18 frames
    // across the 3-slot pool while the render thread drains & renders concurrently.
    let (ui_tx, ui_rx) = std::sync::mpsc::channel::<PendingVelloGpuUi>();
    let worker_tx = recycle_tx.clone();
    let producer = std::thread::spawn(move || {
        let mut local_pool = pool;
        for f in 0..18u32 {
            while let Ok(pair) = recycle_rx.try_recv() {
                local_pool.push(pair);
            }
            let (mut sc, mut rs) = match local_pool.pop() {
                Some(p) => p,
                None => recycle_rx.recv().expect("recycle channel open"),
            };
            let g0 = (f * 3) % 48 + 1;
            let l0 = (f * 5) % 90 + 10;
            draw_mixed_cjk_latin_frame(
                &mut sc,
                &mut rs,
                &cjk_font,
                &latin_font,
                &[g0, g0 + 1, g0 + 2, g0 + 3],
                &[l0, l0 + 2, l0 + 4, l0 + 6, l0 + 8],
                g0 + 4,
                None,
            );
            ui_tx
                .send(PendingVelloGpuUi {
                    tex_id,
                    width: w,
                    height: h,
                    reallocated: false,
                    scene: sc,
                    resources: rs,
                    ext_images: Vec::new(),
                    canvas_textures: Vec::new(),
                    backdrop_blur_rects: Vec::new(),
                    recycle_tx: worker_tx.clone(),
                })
                .expect("send pending ui");
        }
    });

    let mut rendered_frames = 0u32;
    while let Ok(pending) = ui_rx.recv() {
        exec.queue_vello_gpu_ui(pending);
        assert!(run_pass(&mut exec, tex_id, None));
        rendered_frames += 1;
    }
    producer.join().expect("producer thread must not panic");
    assert_eq!(rendered_frames, 18);
}
