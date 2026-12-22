use super::*;

#[test]
fn vello_tile_bindings_follow_sampler_and_texture_lifetimes() {
    let exec = crate::executor::WgpuKernelExecutor::new_headless().expect("headless GPU");
    let device = exec.device();
    let mut host = UiCompositorHost::default();
    let format = wgpu::TextureFormat::Rgba8Unorm;
    host.ensure_pipeline(device, format);
    let mut tile = GpuCompositorTex::new(device, 8, 8, "test.ui-tile");
    let binding = |tile: &mut GpuCompositorTex, host: &UiCompositorHost, linear: bool| {
        let sampler = if linear {
            &host.linear_sampler
        } else {
            &host.nearest_sampler
        };
        tile.binding(
            device,
            host.bgl.as_ref().unwrap(),
            sampler.as_ref().unwrap(),
            "test.tile-bg",
        )
    };
    let nearest = binding(&mut tile, &host, false);
    assert_eq!(nearest, binding(&mut tile, &host, false));
    let linear = binding(&mut tile, &host, true);
    assert_ne!(nearest, linear);
    assert_eq!(linear, binding(&mut tile, &host, true));
    let _ = host.trim_transient();
    host.ensure_pipeline(device, format);
    assert_eq!(linear, binding(&mut tile, &host, true));
    let switched = binding(&mut tile, &host, false);
    assert_ne!(linear, switched);
    assert_eq!(switched, binding(&mut tile, &host, false));
    tile.destroy();
    let mut replacement = GpuCompositorTex::new(device, 8, 8, "test.ui-tile");
    assert_ne!(switched, binding(&mut replacement, &host, false));
    replacement.destroy();
    host.clear_and_destroy();
}

#[test]
fn vello_retained_overlay_preserves_z_order_and_refuses_read_dependencies() {
    let exec = crate::executor::WgpuKernelExecutor::new_headless().expect("headless GPU");
    let device = exec.device();
    let mut host = UiCompositorHost::default();
    let target = GpuCompositorTex::new(device, 8, 4, "test.scene");
    let key = UiTileKey {
        slice_id: 3,
        tx: 0,
        ty: 0,
    };
    let mut plan = UiCompositorPlan {
        ui_width: 8,
        ui_height: 4,
        scale_bits: 1_f64.to_bits(),
        compositor_epoch: 1,
        full_invalidate: false,
        trees: UiPropertyTrees::new_with_roots(8, 4),
        ops: vec![UiCompositorOp::DrawTileSlice {
            slice_id: 3,
            transform_id: 0,
            clip_id: 0,
            effect_id: 0,
        }],
        active_tiles: vec![UiActiveTile {
            key,
            width: 4,
            height: 4,
        }],
        active_vector_layers: vec![],
    };
    host.sync_pools_for_plan(device, &plan);
    let tile = &host.tiles[&key].texture;
    exec.queue.write_texture(
        tile.as_image_copy(),
        &[128, 0, 0, 128].repeat(16),
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(16),
            rows_per_image: Some(4),
        },
        tile.size(),
    );
    let empty = HashMap::new();
    let prepare = |host: &mut UiCompositorHost, id| {
        host.prepare_overlay(device, &exec.queue, id, &target.texture, &empty, &empty)
    };
    host.queue_compositor_only_update(7, plan.clone());
    assert!(prepare(&mut host, 6).is_none());
    for separate in [true, false] {
        let draws = prepare(&mut host, 7).expect("retained quads");
        let mut encoder = device.create_command_encoder(&Default::default());
        for step in 0..=usize::from(separate) {
            let load = if step == 0 {
                wgpu::LoadOp::Clear(wgpu::Color::BLUE)
            } else {
                wgpu::LoadOp::Load
            };
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target.view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            if step == usize::from(separate) {
                host.draw_quads(&mut pass, target.texture.format(), draws.clone());
            }
        }
        exec.queue.submit([encoder.finish()]);
        let (_, _, pixels) = exec.readback_raw_texture_rgba8(&target.texture).unwrap();
        for (i, pixel) in pixels.chunks_exact(4).enumerate() {
            if i % 8 < 4 {
                assert_eq!(pixel, [128, 0, 127, 255]);
            } else {
                assert_eq!(pixel, [0, 0, 255, 255]);
            }
        }
    }
    for op in [
        UiCompositorOp::BackdropBlur {
            rects: vec![],
            clip_id: 0,
            effect_id: 0,
        },
        UiCompositorOp::DrawPromotedCanvas {
            tagged_tex_id: 21,
            local_rect: [0., 0., 4., 4.],
            radii: [0.; 4],
            transform_id: 0,
            clip_id: 0,
            effect_id: 0,
            straight_alpha: false,
        },
    ] {
        plan.ops.push(op);
        host.queue_compositor_only_update(7, plan.clone());
        assert!(prepare(&mut host, 7).is_none());
        plan.ops.pop();
    }
    host.queue_compositor_only_update(7, plan);
    assert!(prepare(&mut host, 7).is_some());
    host.retire_for_texture(7);
    assert!(prepare(&mut host, 7).is_none());
}
