use super::*;
use crate::types::NativeMeshDesc;
use forgeax_render_kernel_core::scene::{
    OP_SET_SKIN_JOINTS, SCENE_DELTA_MAGIC, SCENE_DELTA_VERSION,
};

fn write_joint(scene: &mut RetainedRenderScene, slot: u32, value: f32) {
    // Exercise FXK1 decoding, including the identity-filled gap before a sparse write.
    let mut words = [0u32; 36];
    words[0] = SCENE_DELTA_MAGIC;
    words[1] = SCENE_DELTA_VERSION;
    words[2] = scene.epoch;
    words[3] = scene.revision + 1;
    words[4] = scene.revision;
    words[6] = 1;
    words[7] = 80;
    words[16] = u32::from(OP_SET_SKIN_JOINTS);
    words[17] = 72;
    words[18] = slot;
    words[19] = 1;
    words[20] = value.to_bits();
    scene
        .apply_scene_delta(words.map(u32::to_le_bytes).as_flattened())
        .unwrap();
}

#[test]
fn mixed_joint_uploads_preserve_the_other_path_across_repeated_growth() {
    let Some(mut exec) = setup_joint_target() else {
        return;
    };
    let mut scene = RetainedRenderScene::new();
    let pixel = |exec: &mut WgpuKernelExecutor| read_pixel(exec, 1, BINDING_KIND_SCENE_SKIN_JOINTS);
    exec.upload_skin_joints(0, &[0.25; 16]).unwrap();
    assert_eq!(pixel(&mut exec), [64, 0, 0, 255]);
    exec.sync_scene_gpu_buffers(&mut scene, &[]);
    write_joint(&mut scene, 64, 0.75);
    exec.sync_scene_gpu_buffers(&mut scene, &[]);
    let mixed = pixel(&mut exec);
    eprintln!("retained growth after direct slot 0: {mixed:?}");
    assert_eq!(mixed, [64, 191, 0, 255]);
    // Dirty retained slots supersede old direct writes. An unrelated direct
    // expansion and an aborted batch must not resurrect superseded values.
    write_joint(&mut scene, 0, 0.5);
    exec.sync_scene_gpu_buffers(&mut scene, &[]);
    exec.begin_frame_batch();
    exec.upload_skin_joints(128, &[1.; 16]).unwrap();
    exec.abort_frame_batch();
    assert_eq!(pixel(&mut exec), [128, 191, 0, 255]);
    exec.upload_skin_joints(64, &[0.25; 16]).unwrap();
    write_joint(&mut scene, 256, 1.);
    exec.sync_scene_gpu_buffers(&mut scene, &[]);
    assert_eq!(pixel(&mut exec), [128, 64, 0, 255]);
    write_joint(&mut scene, 64, 0.);
    write_joint(&mut scene, 512, 1.);
    exec.sync_scene_gpu_buffers(&mut scene, &[]);
    assert_eq!(pixel(&mut exec), [128, 0, 0, 255]);
}

#[test]
fn external_mesh_buffer_switch_rebinds_only_that_mesh() {
    let Some(mut exec) = setup_joint_target() else {
        return;
    };
    let data = |red: f32| [red; 16].map(f32::to_le_bytes);
    exec.create_mesh(
        77,
        &NativeMeshDesc {
            vertex_layout_id: 1,
            vertex_count: 1,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            label: None,
            ..Default::default()
        },
        data(0.5).as_flattened(),
        None,
    );
    for (id, red) in [(10, 1.), (20, 0.)] {
        exec.create_buffer(
            id,
            &NativeBufferDesc {
                label: None,
                size: 64,
                usage: (wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::VERTEX).bits(),
            },
            Some(data(red).as_flattened()),
        );
    }
    // Use the same pipeline and group layout for a second, unrelated logical resource.
    exec.upload_skin_joints(0, &[1.; 16]).unwrap();
    assert_eq!(
        read_pixel(&mut exec, 1, BINDING_KIND_SCENE_SKIN_JOINTS)[0],
        255
    );
    let other = exec.frame_bg_cache[0].clone();
    let mut reds = Vec::new();
    for id in [Some(10), Some(10), Some(20), None, Some(10)] {
        let prior = exec.frame_bg_cache.last().cloned();
        exec.set_mesh_external_vertex_buffer(77, id).unwrap();
        reds.push(read_pixel(&mut exec, 1, BINDING_KIND_MESH_VB)[0]);
        assert_eq!(exec.frame_bg_cache.len(), 2);
        assert_eq!(exec.frame_bg_cache[0], other);
        if reds.len() == 2 {
            assert_eq!(prior.as_ref(), exec.frame_bg_cache.last());
        }
    }
    eprintln!("external mesh A/A/B/base/A: {reds:?}");
    assert_eq!(reds, [255, 255, 0, 128, 255]);
    exec.destroy_buffer(10);
    assert_eq!(read_pixel(&mut exec, 1, BINDING_KIND_MESH_VB)[0], 128);
    exec.create_buffer(
        10,
        &NativeBufferDesc {
            label: None,
            size: 64,
            usage: (wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::VERTEX).bits(),
        },
        Some(data(0.25).as_flattened()),
    );
    assert_eq!(read_pixel(&mut exec, 1, BINDING_KIND_MESH_VB)[0], 64);
    exec.begin_frame_batch();
    exec.set_mesh_external_vertex_buffer(77, Some(20)).unwrap();
    exec.set_mesh_external_vertex_buffer(77, None).unwrap();
    exec.abort_frame_batch();
    assert_eq!(read_pixel(&mut exec, 1, BINDING_KIND_MESH_VB)[0], 128);
}

const IDENTITY: [f32; 16] = [
    1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.,
];

fn arm_hzb(exec: &mut WgpuKernelExecutor) {
    let mut bounds = [0u32; 28];
    bounds[..16].copy_from_slice(&IDENTITY.map(f32::to_bits));
    bounds[18] = 0.25f32.to_bits();
    bounds[22] = 0.5f32.to_bits();
    bounds[24] = 1;
    let pending = TwoPhaseHzbPending {
        width: 8,
        height: 8,
        curr_vp: IDENTITY,
        prev_vp: IDENTITY,
        reset_hzb: false,
        bounds_mode: 1,
        frustum_cull_enabled: false,
        require_visible_surface_target: false,
    };
    exec.upload_occlusion_culling_data(
        bounds.map(u32::to_le_bytes).as_flattened(),
        112,
        Some(pending),
    );
}

fn cull_one_object(exec: &mut WgpuKernelExecutor) -> Vec<u32> {
    let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    arm_hzb(exec);
    let pending = exec.hzb_two_phase_pending.take().unwrap();
    let device = &exec.device;
    let depth = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("test.reverse-z"),
        size: wgpu::Extent3d {
            width: 8,
            height: 8,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Depth32Float,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    });
    let view = depth.create_view(&Default::default());
    let mut encoder = device.create_command_encoder(&Default::default());
    drop(encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
            view: &view,
            depth_ops: Some(wgpu::Operations {
                load: wgpu::LoadOp::Clear(0.75),
                store: wgpu::StoreOp::Store,
            }),
            stencil_ops: None,
        }),
        ..Default::default()
    }));
    let scene = exec.scene_4bgl.as_ref().unwrap();
    let objects = scene.scene_objects_buffer();
    let rows = scene.instance_rows_buffer();
    exec.queue
        .write_buffer(objects.0, 0, IDENTITY.map(f32::to_le_bytes).as_flattened());
    exec.queue.write_buffer(rows.0, 0, &[0; 4]);
    let hzb = exec.hzb_occlusion.as_mut().unwrap();
    assert!(hzb.prepare_frame(device, None, &pending));
    assert_eq!(hzb.record_early_draw(3, 1, 0, 0, 0), Some(0));
    hzb.encode_early_cull(device, &mut encoder, objects, rows, None);
    assert_eq!(hzb.record_late_draw(), Some(0));
    hzb.encode_build_curr_hzb_and_late_cull(device, &mut encoder, &view, objects, rows, None);
    hzb.encode_update_prev_hzb(device, &mut encoder, &view);
    hzb.upload_before_submit(&exec.queue);
    exec.queue.submit([encoder.finish()]);
    hzb.commit_submitted_frame();
    if let Some(error) = pollster::block_on(scope.pop()) {
        panic!("HZB frame: {error}");
    }
    let ticket = exec.begin_hzb_read_cull_counters().unwrap();
    exec.poll_device_sync();
    let bytes = exec.poll_read_buffer(ticket).unwrap().unwrap();
    let counts: Vec<_> = bytes
        .chunks_exact(4)
        .map(|b| u32::from_le_bytes(b.try_into().unwrap()))
        .collect();
    eprintln!(
        "HZB counters on device {}: {counts:?}",
        exec.device_generation
    );
    counts
}

#[test]
fn recovery_discards_hzb_history_bounds_and_pending_work() {
    let Some(mut exec) = headless() else { return };
    if !exec.supports_hzb_occlusion() {
        eprintln!("SKIP: two-phase HZB unsupported");
        return;
    }
    let first = [1, 0, 0, 0];
    let hidden = [0, 1, 0, 1];
    assert_eq!(cull_one_object(&mut exec), first);
    assert_eq!(cull_one_object(&mut exec), hidden);
    let previous = exec.device.clone();
    arm_hzb(&mut exec);
    exec.recover_device().unwrap();
    assert_ne!(exec.device, previous);
    let stale = (
        exec.hzb_is_history_valid(),
        exec.hzb_two_phase_pending.is_some(),
        exec.hzb_pyramid_memory_bytes(),
    );
    eprintln!("after recovery (history, pending, bytes): {stale:?}");
    assert_eq!(cull_one_object(&mut exec), first);
    assert_eq!(stale, (false, false, 0));
    assert_eq!(cull_one_object(&mut exec), hidden);
}
