use super::*;
use forgeax_render_kernel_core::planner::cmd_header;

#[path = "frame_resource_changes.rs"]
mod resource_changes;

fn headless() -> Option<WgpuKernelExecutor> {
    match WgpuKernelExecutor::new_headless() {
        Ok(exec) => {
            let adapter = exec.adapter.as_ref().unwrap().get_info();
            eprintln!(
                "RUN: {} {:?} {:?}",
                adapter.name, adapter.device_type, adapter.backend
            );
            Some(exec)
        }
        Err(NativeKernelError::AdapterUnavailable) => {
            eprintln!("SKIP: no headless adapter");
            None
        }
        Err(err) => panic!("failed to initialize headless executor: {err:?}"),
    }
}

fn setup(exec: &mut WgpuKernelExecutor) {
    exec.register_shader_program(
        7,
        NativeShaderProgramDesc {
            code: r#"
@group(0) @binding(0) var<uniform> color: vec4f;
@vertex fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let p = array(vec2f(-1., -1.), vec2f(3., -1.), vec2f(-1., 3.));
    return vec4f(p[i], 0., 1.);
}
@fragment fn fs_main() -> @location(0) vec4f { return color; }
"#
            .to_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    for format_code in [1u8, 3] {
        exec.create_texture(
            u32::from(format_code),
            &NativeTextureDesc {
                width: 1,
                height: 1,
                format_code,
                usage: (wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC)
                    .bits(),
                mip_level_count: 1,
                array_layer_count: 1,
                sample_count: 1,
                ..Default::default()
            },
            None,
        );
    }
}

fn render(exec: &mut WgpuKernelExecutor, target: u32) {
    let expected = if target == 1 {
        [255, 0, 0, 255]
    } else {
        [0, 0, 255, 255]
    };
    assert_eq!(
        read_pixel(exec, target, BINDING_KIND_UNIFORM_SLICE),
        expected
    );
}

fn read_pixel(exec: &mut WgpuKernelExecutor, target: u32, binding: u32) -> Vec<u8> {
    let size = if binding == BINDING_KIND_UNIFORM_SLICE {
        16
    } else {
        0
    };
    let handle = if matches!(binding, BINDING_KIND_BUFFER | BINDING_KIND_MESH_VB) {
        77
    } else {
        0
    };
    #[rustfmt::skip]
    let words = [
        cmd_header(PHYS_DEF_BINDING_SET, 6), 9, 1, binding << 16, handle, size,
        cmd_header(PHYS_BEGIN_RENDER_PASS, 11), 0, 1, target, 0, 0, 0, 0, 0, 0, 0,
        cmd_header(PHYS_DRAW_FULLSCREEN, 3), 7, 9,
        cmd_header(PHYS_END_RENDER_PASS, 1),
        cmd_header(PHYS_REQUEST_READBACK, 4), target, 42, 0,
    ];
    let red = [1.0f32, 0.0, 0.0, 1.0].map(f32::to_le_bytes);
    let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let draws = exec.execute_physical_stream(&words, red.as_flattened());
    if let Some(error) = pollster::block_on(scope.pop()) {
        panic!("format {target}: {error}");
    }
    assert_eq!(draws.unwrap(), 1);
    exec.readback_ticket(42).unwrap().3
}

#[test]
fn batch_end_and_abort_release_stale_handles_without_discarding_other_groups() {
    let Some(mut exec) = headless() else { return };
    setup(&mut exec);
    render(&mut exec, 1);
    let unaffected = exec.frame_bg_cache[0].clone();
    let replace = |exec: &mut WgpuKernelExecutor, red: f32| {
        let data = [red, 1. - red, 0., 1.].map(f32::to_le_bytes);
        exec.create_buffer(
            77,
            &NativeBufferDesc {
                label: None,
                size: 16,
                usage: wgpu::BufferUsages::UNIFORM.bits(),
            },
            Some(data.as_flattened()),
        );
    };
    replace(&mut exec, 1.);
    assert_eq!(
        read_pixel(&mut exec, 1, BINDING_KIND_BUFFER),
        [255, 0, 0, 255]
    );
    for abort in [true, false] {
        exec.begin_frame_batch();
        exec.begin_frame_batch();
        exec.destroy_buffer(77);
        replace(&mut exec, 0.);
        exec.end_frame_batch();
        if abort {
            exec.abort_frame_batch();
        } else {
            exec.end_frame_batch();
        }
        assert_eq!(exec.frame_bg_cache, [unaffected.clone()]);
        assert_eq!(
            read_pixel(&mut exec, 1, BINDING_KIND_BUFFER),
            [0, 255, 0, 255]
        );
    }
}

fn setup_joint_target() -> Option<WgpuKernelExecutor> {
    let mut exec = headless()?;
    if !exec.supports_scene_4bgl() {
        eprintln!("SKIP: joint palette test requires scene 4BGL");
        return None;
    }
    setup(&mut exec);
    exec.register_shader_program(
        7,
        NativeShaderProgramDesc {
            code: r#"
@group(0) @binding(0) var<storage, read> joints: array<mat4x4f>;
@vertex fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let p = array(vec2f(-1., -1.), vec2f(3., -1.), vec2f(-1., 3.));
    return vec4f(p[i], 0., 1.);
}
@fragment fn fs_main() -> @location(0) vec4f {
    var tail = 0.;
    if (arrayLength(&joints) > 64u) { tail = joints[64][0].x; }
    return vec4f(joints[0][0].x, tail, 0., 1.);
}
"#
            .to_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    Some(exec)
}

#[test]
fn replacing_a_whole_joint_palette_keeps_only_current_bindings() {
    let Some(mut exec) = setup_joint_target() else {
        return;
    };
    let pixel = |exec: &mut WgpuKernelExecutor| read_pixel(exec, 1, BINDING_KIND_SCENE_SKIN_JOINTS);
    exec.upload_skin_joints(0, &vec![1.; 46 * 16]).unwrap();
    assert_eq!(pixel(&mut exec), [255, 0, 0, 255]);
    let old = exec.frame_bg_cache[0].clone();
    let mut large = vec![0.; 424 * 16];
    large[64 * 16] = 1.;
    exec.upload_skin_joints(0, &large).unwrap();
    for _ in 0..2 {
        assert_eq!(pixel(&mut exec), [0, 255, 0, 255]);
        assert_eq!(exec.frame_bg_cache.len(), 1);
        assert_ne!(exec.frame_bg_cache[0], old);
    }
}

fn check_joint_growth(retained: bool) {
    let Some(mut exec) = setup_joint_target() else {
        return;
    };
    let mut scene = RetainedRenderScene::new();
    let mut upload = |exec: &mut WgpuKernelExecutor, slot: u32, value: f32| {
        let joint = [value; 16];
        if retained {
            scene.skin_joints.resize(slot as usize + 1, [0.; 16]);
            scene.skin_joints[slot as usize] = joint;
            scene.skin_dirty_ranges.push((slot, 1));
            exec.sync_scene_gpu_buffers(&mut scene, &[]);
        } else {
            exec.upload_skin_joints(slot, &joint).unwrap();
        }
    };
    let pixel = |exec: &mut WgpuKernelExecutor| read_pixel(exec, 1, BINDING_KIND_SCENE_SKIN_JOINTS);
    upload(&mut exec, 0, 1.);
    assert_eq!(pixel(&mut exec), [255, 0, 0, 255]);
    let warm = exec.frame_bg_cache[0].clone();
    upload(&mut exec, 63, 1.);
    assert_eq!(pixel(&mut exec), [255, 0, 0, 255]);
    assert_eq!(exec.frame_bg_cache[0], warm);
    upload(&mut exec, 64, 1.);
    assert_eq!(pixel(&mut exec), [255, 255, 0, 255]);
    assert_eq!(exec.frame_bg_cache.len(), 1);
    assert_ne!(exec.frame_bg_cache[0], warm);
    upload(&mut exec, 128, 1.);
    assert_eq!(pixel(&mut exec), [255, 255, 0, 255]);
}

#[test]
fn direct_joint_growth_rebinds_frame_slots_and_preserves_earlier_uploads() {
    check_joint_growth(false);
}

#[test]
fn retained_joint_growth_rebinds_frame_slots_and_preserves_earlier_uploads() {
    check_joint_growth(true);
}

#[test]
fn fullscreen_auto_layout_follows_the_resolved_format_pipeline() {
    let Some(mut exec) = headless() else { return };
    setup(&mut exec);
    render(&mut exec, 1);
    let rgba = exec.frame_bg_cache[0].clone();
    exec.create_buffer(
        77,
        &NativeBufferDesc {
            label: None,
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM.bits(),
        },
        None,
    );
    exec.destroy_buffer(77);
    render(&mut exec, 3);
    assert_eq!(exec.frame_bg_cache.len(), 2);
    assert_ne!(exec.frame_bg_cache[1], rgba);
    render(&mut exec, 1);
    assert_eq!(exec.frame_bg_cache.len(), 2);
    assert_eq!(exec.frame_bg_cache[0], rgba);
}

#[test]
fn device_recovery_retires_query_resources_and_never_aliases_live_tickets() {
    let Some(mut exec) = headless() else { return };
    if !exec.enable_pass_timing(1, 1) {
        eprintln!("SKIP: no TIMESTAMP_QUERY");
        return;
    }
    setup(&mut exec);
    render(&mut exec, 1);
    let old = exec.take_pass_timing_ticket();
    assert_ne!(old, 0);
    exec.begin_frame_batch();
    exec.execute_physical_stream(&[], &[]).unwrap();
    assert!(exec.frame_batch.timing_active);
    exec.recover_device().unwrap();
    assert!(!exec.frame_batch.is_active() && !exec.frame_batch.timing_active);
    assert!(exec.frame_batch.command_buffers.is_empty());
    assert_eq!(exec.device_features, exec.device.features());
    assert!(exec.frame_bg_cache.is_empty() && exec.frame_bg_index.is_empty());
    assert!(exec.pass_timing.is_none());
    assert!(exec.poll_pass_timing(old).is_err());
    assert!(exec.enable_pass_timing(1, 1));
    setup(&mut exec);
    render(&mut exec, 1);
    let fresh = exec.take_pass_timing_ticket();
    assert_ne!(fresh, 0);
    assert_ne!(fresh, old);
    exec.release_pass_timing(old);
    assert!(exec.poll_pass_timing(old).is_err());
    assert!(exec.poll_pass_timing(fresh).unwrap().is_some());
}
