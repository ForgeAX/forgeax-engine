use super::*;

#[test]
fn vello_tile_bindings_follow_sampler_and_texture_lifetimes() {
    let exec = crate::executor::WgpuKernelExecutor::new_headless().expect("headless GPU");
    let device = exec.device();
    let mut host = UiCompositorHost::default();
    host.ensure_bindings(device);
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
    host.ensure_bindings(device);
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
    let draw = |host: &mut UiCompositorHost, separate: bool| {
        let draws = prepare(host, 7).expect("retained quads");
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
        pixels
    };
    for separate in [true, false] {
        let pixels = draw(&mut host, separate);
        for (i, pixel) in pixels.chunks_exact(4).enumerate() {
            if i % 8 < 4 {
                assert_eq!(pixel, [128, 0, 127, 255]);
            } else {
                assert_eq!(pixel, [0, 0, 255, 255]);
            }
        }
    }
    // A clip outside the tile, but inside the target, forces the full path.
    assert!(prepare(&mut host, 7).unwrap().plain);
    let reference = draw(&mut host, false);
    let mut clipped = plan.clone();
    clipped.trees.clips.push(UiClipNode::root(6, 4));
    let UiCompositorOp::DrawTileSlice { clip_id, .. } = &mut clipped.ops[0] else {
        unreachable!()
    };
    *clip_id = 1;
    clipped.compositor_epoch += 1;
    host.queue_compositor_only_update(7, clipped.clone());
    assert!(!prepare(&mut host, 7).unwrap().plain);
    assert_eq!(draw(&mut host, false), reference);
    clipped.trees.clips[1].local_rect[2] = 2.0;
    clipped.compositor_epoch += 1;
    host.queue_compositor_only_update(7, clipped);
    for (i, pixel) in draw(&mut host, false).chunks_exact(4).enumerate() {
        let expected = if i % 8 < 2 {
            [128, 0, 127, 255]
        } else {
            [0, 0, 255, 255]
        };
        assert_eq!(pixel, expected);
    }
    plan.compositor_epoch += 3;
    host.queue_compositor_only_update(7, plan.clone());
    assert!(prepare(&mut host, 7).unwrap().plain);
    // A fractional shift uses the linear sampler. Non-uniform texels catch a stretched
    // sub-rectangle, and the transparent border must contribute to both edge samples.
    plan.trees.transforms[0].local[4] = 0.375;
    plan.trees.transforms[0].local[5] = -0.125;
    let mut rgba = [0u8; 64];
    rgba[4..8].copy_from_slice(&[128, 0, 0, 128]);
    rgba[20..24].copy_from_slice(&[0, 255, 0, 255]);
    exec.queue.write_texture(
        host.tiles[&key].texture.as_image_copy(),
        &rgba,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(16),
            rows_per_image: Some(4),
        },
        host.tiles[&key].texture.size(),
    );
    host.queue_compositor_only_update(7, plan.clone());
    let full = draw(&mut host, false);
    assert!(full.chunks_exact(4).any(|p| p[1] > 0 && p[1] < 255));
    host.tiles.get_mut(&key).unwrap().ink = TileInk([1, 0, 2, 2]);
    assert_eq!(draw(&mut host, true), full);
    assert_eq!(draw(&mut host, false), full);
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

#[test]
fn retained_tile_ink_follows_atlas_partial_updates_and_replacement() {
    let mut ink = TileInk([0, 0, 96, 48]);
    let tile = UiActiveTile {
        key: UiTileKey {
            slice_id: 1,
            tx: 1,
            ty: 2,
        },
        width: 96,
        height: 48,
    };
    ink.update(Some([60, 13, 95, 37]), None, [64, 16], [0, 0], [96, 48]);
    assert_eq!(ink.0, [0, 0, 31, 21]);
    ink.update(
        Some([68, 22, 84, 42]),
        Some([40, 24, 56, 40]),
        [64, 16],
        [40, 24],
        [96, 48],
    );
    assert_eq!(ink.0, [0, 0, 56, 40]);
    let (local, uv) = ink.quad(&tile).unwrap();
    assert_eq!(local, [512., 1024., 569., 1065.]);
    assert_eq!(uv, [0., 0., 57. / 96., 41. / 48.]);
    ink.update(Some([0; 4]), Some([0, 0, 64, 40]), [0; 2], [0; 2], [96, 48]);
    assert!(ink.quad(&tile).is_none());
    ink.update(None, None, [0; 2], [0; 2], [96, 48]);
    assert_eq!(ink.quad(&tile).unwrap().1, [0., 0., 1., 1.]);
}
