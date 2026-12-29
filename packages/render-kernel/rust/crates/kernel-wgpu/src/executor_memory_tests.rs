use super::*;
use crate::types::{NativeMeshDesc, NativeShaderProgramDesc};

#[test]
fn trim_reclaims_shader_modules_and_unused_rt_tables_then_rebuilds_lazily() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let wgsl = r#"
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(1.0, 0.0, 0.0, 1.0);
}
"#;
    exec.register_shader_program(
        7,
        NativeShaderProgramDesc {
            label: Some("test.reclaim".to_owned()),
            code: wgsl.to_owned(),
            ..Default::default()
        },
    )
    .expect("register shader");
    assert!(exec.shaders.get(&7).unwrap().module.is_some());

    let verts: [f32; 9] = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
    let vbytes: &[u8] = unsafe {
        std::slice::from_raw_parts(verts.as_ptr() as *const u8, std::mem::size_of_val(&verts))
    };
    let indices: [u16; 3] = [0, 1, 2];
    let ibytes: &[u8] = unsafe {
        std::slice::from_raw_parts(
            indices.as_ptr() as *const u8,
            std::mem::size_of_val(&indices),
        )
    };
    exec.create_mesh(
        1,
        &NativeMeshDesc {
            label: Some("test.tri".to_owned()),
            vertex_count: 3,
            index_count: 3,
            is_uint32_index: false,
            topology: 0,
            vertex_layout_id: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            ..Default::default()
        },
        vbytes,
        Some(ibytes),
    );

    // create_mesh must NOT eagerly allocate HWRT CPU triangle/normal tables before RT is used.
    #[cfg(not(target_arch = "wasm32"))]
    {
        let m = exec.meshes.get(&1).unwrap();
        assert!(
            m.rt_indices.is_none() && m.rt_triangles.is_none(),
            "create_mesh must stay lazy for HWRT CPU tables until scene_accel is actually used"
        );
        if exec.ray_query_supported() {
            // Lazy GPU readback hydration must reconstruct exact face normal [0, 0, 1] on demand.
            let empty_scene = RetainedRenderScene::new();
            exec.ensure_rt_mesh_tables(&empty_scene, &[1], true, false);
            let m = exec.meshes.get(&1).unwrap();
            let tris = m.rt_triangles.as_ref().expect("hydrated rt triangles");
            assert_eq!(tris.len(), 1);
            let expected_z_oct = crate::scene_accel::pack_oct_snorm2x16([0.0, 0.0, 1.0]);
            assert_eq!(tris[0][9], expected_z_oct, "face_n oct16={:#x}", tris[0][9]);
            assert_eq!(m.rt_indices.as_deref(), Some(&[0u32, 1, 2][..]));
        }
    }

    // Off-frustum shader whose first PSO has not yet been built must survive idle sweep.
    exec.executed_frame_count = 700;
    exec.reclaim_idle_shader_modules();
    assert!(
        exec.shaders.get(&7).unwrap().module.is_some(),
        "idle sweep must not evict ShaderModule before its first PSO has been compiled"
    );

    let _ = exec.trim_pool_textures();
    assert!(
        exec.shaders.get(&7).unwrap().module.is_none(),
        "trim_pool_textures must release parsed wgpu::ShaderModule / naga IR"
    );
    #[cfg(not(target_arch = "wasm32"))]
    {
        let m = exec.meshes.get(&1).unwrap();
        assert!(
            m.rt_indices.is_none() && m.rt_triangles.is_none(),
            "trim_pool_textures must drop unused HWRT CPU tables when scene_accel was never used"
        );
    }

    // Subsequent PSO creation must transparently recompile the shader module from desc.code.
    exec.ensure_fullscreen_pipeline(7, 1);
    assert!(exec.shaders.get(&7).unwrap().module.is_some());
    assert!(exec.shaders.get(&7).unwrap().has_compiled_pso);
    assert!(exec.shaders.get(&7).unwrap().fullscreen_pipeline.is_some());

    // Once at least one PSO is compiled and 60 frames elapse, idle sweep reclaims it promptly.
    exec.executed_frame_count += 60;
    exec.reclaim_idle_shader_modules();
    assert!(exec.shaders.get(&7).unwrap().module.is_none());
}

fn push_phys_render_pass(
    cmds: &mut Vec<u32>,
    color_handles: &[u32],
    depth_handle: Option<(u32, f32)>,
) {
    let has_depth = depth_handle.is_some();
    let word_len = 3 + color_handles.len() * 8 + if has_depth { 6 } else { 0 };
    cmds.push(((word_len as u32) << 16) | (PHYS_BEGIN_RENDER_PASS as u32));
    cmds.push(0); // pass_id
    cmds.push((color_handles.len() as u32) | ((has_depth as u32) << 8));
    for &h in color_handles {
        cmds.push(h);
        cmds.push(0); // resolve_handle
        cmds.push(0); // mip_layer
        cmds.push(0); // load=Clear, store=Store
        cmds.push(0f32.to_bits());
        cmds.push(0f32.to_bits());
        cmds.push(0f32.to_bits());
        cmds.push(1f32.to_bits());
    }
    if let Some((dh, clear_depth)) = depth_handle {
        cmds.push(dh);
        cmds.push(0); // mip_layer
        cmds.push(0); // depth load=Clear, store=Store
        cmds.push(clear_depth.to_bits());
        cmds.push(0); // stencil ops
        cmds.push(0); // stencil clear
    }
    cmds.push((1u32 << 16) | (PHYS_END_RENDER_PASS as u32));
}

#[test]
fn stream_has_persistent_side_effects_distinguishes_swapchain_and_persistent_work() {
    let mut swapchain_only = Vec::new();
    push_phys_render_pass(&mut swapchain_only, &[SURFACE_SWAPCHAIN_HANDLE], None);
    assert!(stream_uses_swapchain(&swapchain_only));
    assert!(!stream_has_persistent_side_effects(&swapchain_only));

    let mut temp_and_swapchain = Vec::new();
    push_phys_render_pass(&mut temp_and_swapchain, &[TEMP_TEXTURE_TAG_BIT | 1], None);
    push_phys_render_pass(&mut temp_and_swapchain, &[SURFACE_SWAPCHAIN_HANDLE], None);
    assert!(stream_uses_swapchain(&temp_and_swapchain));
    assert!(!stream_has_persistent_side_effects(&temp_and_swapchain));

    let mut shadow_and_swapchain = Vec::new();
    push_phys_render_pass(&mut shadow_and_swapchain, &[], Some((42, 1.0)));
    push_phys_render_pass(&mut shadow_and_swapchain, &[SURFACE_SWAPCHAIN_HANDLE], None);
    assert!(stream_uses_swapchain(&shadow_and_swapchain));
    assert!(stream_has_persistent_side_effects(&shadow_and_swapchain));

    let mut mipgen_and_swapchain = Vec::new();
    mipgen_and_swapchain.push((2u32 << 16) | (PHYS_GENERATE_MIPS as u32));
    mipgen_and_swapchain.push(99);
    push_phys_render_pass(&mut mipgen_and_swapchain, &[SURFACE_SWAPCHAIN_HANDLE], None);
    assert!(stream_uses_swapchain(&mipgen_and_swapchain));
    assert!(stream_has_persistent_side_effects(&mipgen_and_swapchain));
}

#[test]
fn should_sync_drain_staging_bounds_mobile_scene_switches_and_pipelines_desktop_gameplay() {
    assert!(WgpuKernelExecutor::should_sync_drain_staging(0, false));
    assert!(WgpuKernelExecutor::should_sync_drain_staging(0, true));
    // Mobile mid-session scene switches (e.g. prison -> miami where executed_frame_count > 0)
    // must still synchronously drain >=16 MiB bulk staging flushes to avoid iOS Jetsam OOM.
    assert!(WgpuKernelExecutor::should_sync_drain_staging(360, true));
    // Active desktop gameplay keeps staging flushes pipelined without full wait_indefinitely stalls.
    assert!(!WgpuKernelExecutor::should_sync_drain_staging(360, false));
}

#[test]
fn suspended_swapchain_preserves_persistent_depth_and_mipgen_and_inits_depth_to_one() {
    let mut exec = WgpuKernelExecutor::new_headless().expect("headless wgpu executor");
    exec.surface_suspended = true;

    // 1. Newly created Depth32Float render attachment must be initialized to 1.0 (unshadowed).
    const DEPTH_TEX_ID: u32 = 501;
    const COLOR_MIP_TEX_ID: u32 = 502;
    exec.create_texture(
        DEPTH_TEX_ID,
        &NativeTextureDesc {
            width: 4,
            height: 4,
            format_code: 6, // Depth32Float
            usage: 0x04 | 0x10, // TEXTURE_BINDING | RENDER_ATTACHMENT
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("test.shadow-depth".to_owned()),
            ..Default::default()
        },
        None,
    );

    let sample_depth_lit = |exec: &WgpuKernelExecutor| -> u8 {
        let depth_view = &exec.textures.get(&DEPTH_TEX_ID).unwrap().view;
        let cmp_sampler = exec.device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("test.shadow-cmp"),
            compare: Some(wgpu::CompareFunction::Greater),
            ..Default::default()
        });
        let shader = exec
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("test.shadow-probe"),
                source: wgpu::ShaderSource::Wgsl(
                    r#"
@group(0) @binding(0) var shadow_tex: texture_depth_2d;
@group(0) @binding(1) var shadow_smp: sampler_comparison;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
return vec4<f32>(p[i], 0.0, 1.0);
}
@fragment fn fs() -> @location(0) vec4<f32> {
let lit = textureSampleCompare(shadow_tex, shadow_smp, vec2<f32>(0.5, 0.5), 0.5);
return vec4<f32>(lit, lit, lit, 1.0);
}
"#
                    .into(),
                ),
            });
        let pso = exec
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("test.shadow-probe-pso"),
                layout: None,
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &[],
                },
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some("fs"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba8Unorm,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            });
        let bg = exec.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("test.shadow-probe-bg"),
            layout: &pso.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(depth_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&cmp_sampler),
                },
            ],
        });
        let out_tex = exec.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("test.shadow-probe-out"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let out_view = out_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let staging = exec.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.shadow-probe-readback"),
            size: 256,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut enc = exec
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: None,
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &out_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&pso);
            pass.set_bind_group(0, &bg, &[]);
            pass.draw(0..3, 0..1);
        }
        enc.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &out_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(256),
                    rows_per_image: Some(1),
                },
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        exec.queue.submit(std::iter::once(enc.finish()));
        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = exec.device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv().unwrap().unwrap();
        let px = slice.get_mapped_range().unwrap()[0];
        staging.unmap();
        px
    };

    assert_eq!(
        sample_depth_lit(&exec),
        255,
        "fresh Depth32Float attachment must initialize to 0.0 (Reverse-Z far / unshadowed)"
    );

    // 2. Swapchain-only stream while suspended must short-circuit cleanly with 0 passes.
    let mut swapchain_only = Vec::new();
    push_phys_render_pass(&mut swapchain_only, &[SURFACE_SWAPCHAIN_HANDLE], None);
    assert_eq!(
        exec.execute_physical_stream(&swapchain_only, &[])
            .expect("suspended swapchain-only stream"),
        0
    );

    // 3. Stream with persistent depth pass + PHYS_GENERATE_MIPS + swapchain pass must execute
    //    persistent work while skipping only the unavailable swapchain pass.
    let red_4x4 = [255u8, 0, 0, 255].repeat(16);
    exec.create_texture(
        COLOR_MIP_TEX_ID,
        &NativeTextureDesc {
            width: 4,
            height: 4,
            format_code: 1, // Rgba8Unorm
            usage: 0x01 | 0x02 | 0x04 | 0x10, // COPY_SRC | COPY_DST | TEXTURE_BINDING | RENDER_ATTACHMENT
            mip_level_count: 3,
            array_layer_count: 1,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("test.mipgen-red".to_owned()),
            ..Default::default()
        },
        Some(&red_4x4),
    );

    let mut mixed_stream = Vec::new();
    // Persistent depth pass clearing shadow texture to 0.75 (> 0.5 in Reverse-Z -> shadowed).
    push_phys_render_pass(&mut mixed_stream, &[], Some((DEPTH_TEX_ID, 0.75)));
    // Persistent mipgen on COLOR_MIP_TEX_ID (2 mip passes: mip 1 and mip 2).
    mixed_stream.push((2u32 << 16) | (PHYS_GENERATE_MIPS as u32));
    mixed_stream.push(COLOR_MIP_TEX_ID);
    // Unavailable swapchain pass that must be skipped without aborting the stream.
    push_phys_render_pass(&mut mixed_stream, &[SURFACE_SWAPCHAIN_HANDLE], None);
    // Readback mip 1 of COLOR_MIP_TEX_ID via ticket 77.
    mixed_stream.push((4u32 << 16) | (PHYS_REQUEST_READBACK as u32));
    mixed_stream.push(COLOR_MIP_TEX_ID);
    mixed_stream.push(77);
    mixed_stream.push(1); // mip=1, layer=0

    let executed = exec
        .execute_physical_stream(&mixed_stream, &[])
        .expect("suspended mixed stream");
    assert_eq!(
        executed, 3,
        "expected 1 persistent depth pass + 2 mipgen passes (swapchain pass skipped)"
    );

    // Verify persistent depth pass actually ran (depth=0.75 -> Greater(0.5, 0.75) = 0).
    assert_eq!(
        sample_depth_lit(&exec),
        0,
        "persistent depth pass must execute even when swapchain is unavailable"
    );

    // Verify PHYS_GENERATE_MIPS populated mip 1 with red rather than leaving zero-init black.
    let (w, h, _fmt, rgba) = exec.readback_ticket(77).expect("mip 1 readback");
    assert_eq!((w, h), (2, 2));
    assert_eq!(
        &rgba[0..4],
        &[255, 0, 0, 255],
        "mip 1 must contain downsampled red pixels instead of zero-init black"
    );
}

#[test]
fn prewarm_uncompiled_scene_psos_compiles_off_frustum_materials_once_then_skips_in_o1() {
    use forgeax_render_kernel_core::pso::{
        PsoKey, PsoStatus, PsoTable, LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_FORWARD_OPAQUE,
    };
    use forgeax_render_kernel_core::scene::{MaterialMeta, MeshMeta, RetainedRenderScene};

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    const SIMPLE_4BGL_WGSL: &str = r#"
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(0.0, 0.0, 0.5, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(1.0, 0.0, 0.0, 1.0);
}
"#;
    let mk_shader = |label: &str| NativeShaderProgramDesc {
        code: SIMPLE_4BGL_WGSL.to_owned(),
        vertex_entry_point: Some("vs_main".to_owned()),
        fragment_entry_point: Some("fs_main".to_owned()),
        compute_entry_point: None,
        layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
        custom_material_layout: None,
        bind_group_layouts: None,
        vertex_buffer_layouts: Vec::new(),
        color_formats: vec!["rgba8unorm".to_owned()],
        no_color_targets: false,
        color_targets: Vec::new(),
        depth_format: None,
        depth_stencil: None,
        sample_count: 1,
        alpha_to_coverage: None,
        blend_mode: None,
        blend_state: None,
        cull_mode: None,
        front_face: None,
        primitive_topology: Some("triangle-list".to_owned()),
        label: Some(label.to_owned()),
        ..Default::default()
    };
    exec.register_shader_program(10, mk_shader("test.vis"))
        .expect("register vis shader");
    exec.register_shader_program(11, mk_shader("test.offfrustum"))
        .expect("register off-frustum shader");

    let mk_mat_desc = |shader_id: u32| NativeMaterialDesc {
        shader_program_id: shader_id,
        layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
        render_state_bits: 0,
        variant_flags: 0,
        queue: 1000,
        base_color_texture_id: None,
        normal_texture_id: None,
        metallic_roughness_texture_id: None,
        emissive_texture_id: None,
        occlusion_texture_id: None,
        sampler_id: None,
        dynamic_texture_ids: Vec::new(),
        custom_bindings: Vec::new(),
        label: None,
    };
    exec.create_material(100, &mk_mat_desc(10), &[0u8; 16]);
    exec.create_material(101, &mk_mat_desc(11), &[0u8; 16]);

    let mut scene = RetainedRenderScene::default();
    let mesh_id = scene
        .meshes
        .insert(MeshMeta {
            vertex_layout_id: 0,
            vertex_count: 3,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
        })
        .expect("insert mesh");
    let mat_vis = scene
        .materials
        .insert(MaterialMeta {
            shader_program_id: 10,
            layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
            render_state_bits: 0,
            variant_flags: 0,
            queue: 1000,
            bind_group_generation: 0,
            dynamic_tex_refs: Vec::new(),
            param_bytes: Vec::new(),
            param_dirty: false,
        })
        .expect("insert mat_vis");
    let mat_off = scene
        .materials
        .insert(MaterialMeta {
            shader_program_id: 11,
            layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
            render_state_bits: 0,
            variant_flags: 0,
            queue: 1000,
            bind_group_generation: 0,
            dynamic_tex_refs: Vec::new(),
            param_bytes: Vec::new(),
            param_dirty: false,
        })
        .expect("insert mat_off");
    // Loading can request a surface before an object exists. A missing pass
    // or stale handle compiles nothing. Repeated live bindings share one PSO.
    let mut pso_table = PsoTable::default();
    let loading = [(mesh_id, mat_vis, 3000); 2];
    let stale = [(mesh_id, u32::MAX, 3000), (u32::MAX, mat_vis, 3000)];
    let mut prepare = |executor: &mut WgpuKernelExecutor, pairs: [(u32, u32, u16); 2]| {
        executor.prewarm_surface_bindings(&scene, &mut pso_table, pairs.into_iter(), false)
    };
    assert_eq!(prepare(&mut exec, loading), 0);
    exec.observed_transparent_pass = Some((3, 1, vec![wgpu::TextureFormat::Rgba8Unorm], None));
    assert_eq!(prepare(&mut exec, stale), 0);
    assert_eq!(prepare(&mut exec, loading), 1);
    assert_eq!(prepare(&mut exec, loading), 0);
    assert_eq!(scene.object_count(), 0);
    for (oid, mid) in [(1u32, mat_vis), (2u32, mat_off)] {
        scene.object_ids.push(oid);
        scene.mesh_ids.push(mesh_id);
        scene.submesh_start.push(0);
        scene.submesh_count.push(1);
        scene.material_ids.push(mid);
        scene.layer_masks.push(1);
        scene.obj_flags.push(1);
        scene.skin_slots.push(0);
        scene.queues.push(1000);
        scene.entity_orders.push(0);
        scene.local_aabb_min.push([-1.0; 3]);
        scene.local_aabb_max.push([1.0; 3]);
        scene.transforms.push([
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ]);
        scene.world_aabb_min.push([-1.0; 3]);
        scene.world_aabb_max.push([1.0; 3]);
        scene.draw_params.push([0.0; 8]);
    }

    // Simulate frame 0 observing forward opaque pass and only compiling the in-frustum shader (10).
    let fmts = vec![wgpu::TextureFormat::Rgba8Unorm];
    exec.observed_opaque_pass = Some((2, 1, fmts.clone(), None));
    let vis_key = PsoKey::pack(
        10,
        0,
        2,
        PASS_TAG_FORWARD_OPAQUE,
        LAYOUT_FAMILY_SCENE_4BGL,
        0,
        0,
    );
    let vis_pso = pso_table.get_or_admit(vis_key, PsoStatus::Ready);
    let vis_w = vis_key.to_u32x4();
    exec.ensure_render_pipeline(
        vis_w[0],
        vis_w[1],
        vis_w[2],
        vis_w[3],
        vis_pso.slot_id,
        1,
        &fmts,
        None,
    );

    let off_key = PsoKey::pack(
        11,
        0,
        2,
        PASS_TAG_FORWARD_OPAQUE,
        LAYOUT_FAMILY_SCENE_4BGL,
        0,
        0,
    );
    let off_w = off_key.to_u32x4();
    assert!(
        !exec.has_compiled_render_pipeline(off_w, u32::MAX, 1, &fmts, None),
        "off-frustum shader must start uncompiled before Flush prewarm"
    );

    let compiled = exec.prewarm_uncompiled_scene_psos(&scene, &mut pso_table);
    assert_eq!(compiled, 1, "expected exactly the 1 off-frustum PSO to compile");
    let off_pso = pso_table.get_or_admit(off_key, PsoStatus::Ready);
    assert!(
        exec.has_compiled_render_pipeline(off_w, off_pso.slot_id, 1, &fmts, None),
        "off-frustum PSO must be cached and ready after Flush prewarm"
    );
    assert_eq!(
        exec.prewarm_uncompiled_scene_psos(&scene, &mut pso_table),
        0,
        "second Flush with unchanged scene must skip in O(1)"
    );
}

#[test]
fn shader_program_lookup_and_pso_eviction_handle_generation_ge_16() {
    use forgeax_render_kernel_core::handles::pack_handle;
    use forgeax_render_kernel_core::pso::{
        PsoKey, PsoStatus, PsoTable, LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_FORWARD_OPAQUE,
    };
    use forgeax_render_kernel_core::scene::{MaterialMeta, MeshMeta, RetainedRenderScene};

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };

    const SIMPLE_4BGL_WGSL: &str = r#"
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(0.0, 0.0, 0.5, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(0.25, 0.5, 0.75, 1.0);
}
"#;
    let mk_shader = |label: &str| NativeShaderProgramDesc {
        code: SIMPLE_4BGL_WGSL.to_owned(),
        vertex_entry_point: Some("vs_main".to_owned()),
        fragment_entry_point: Some("fs_main".to_owned()),
        compute_entry_point: None,
        layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
        custom_material_layout: None,
        vertex_buffer_layouts: Vec::new(),
        color_formats: vec!["rgba8unorm".to_owned()],
        color_targets: Vec::new(),
        depth_format: None,
        depth_stencil: None,
        sample_count: 1,
        alpha_to_coverage: None,
        blend_mode: None,
        blend_state: None,
        cull_mode: None,
        front_face: None,
        primitive_topology: Some("triangle-list".to_owned()),
        label: Some(label.to_owned()),
        ..Default::default()
    };

    // Cycle slot 7 across 16 prior generations so its handle crosses bit 24 (gen == 16 -> 0x0100_0007).
    for gen in 0u32..16u32 {
        let old_id = pack_handle(7, gen);
        exec.register_shader_program(old_id, mk_shader("test.gen-cycle"))
            .expect("register cycling shader");
        exec.destroy_shader_program(old_id);
    }

    let shader_gen16 = pack_handle(7, 16);
    assert_eq!(shader_gen16 & 0xFF00_0000, 0x0100_0000);
    let shader_gen17 = pack_handle(8, 17);
    assert_eq!(shader_gen17 & 0xFF00_0000, 0x0100_0000);

    exec.register_shader_program(shader_gen16, mk_shader("test.gen16"))
        .expect("register gen16 shader");
    exec.register_shader_program(shader_gen17, mk_shader("test.gen17"))
        .expect("register gen17 shader");

    let fmts = vec![wgpu::TextureFormat::Rgba8Unorm];
    let mut pso_table = PsoTable::default();
    let key16 = PsoKey::pack(
        shader_gen16,
        0,
        2,
        PASS_TAG_FORWARD_OPAQUE,
        LAYOUT_FAMILY_SCENE_4BGL,
        0,
        0,
    );
    let pso16 = pso_table.get_or_admit(key16, PsoStatus::Ready);
    let w16 = key16.to_u32x4();
    exec.ensure_render_pipeline(w16[0], w16[1], w16[2], w16[3], pso16.slot_id, 1, &fmts, None);
    assert!(
        exec.has_compiled_render_pipeline(w16, pso16.slot_id, 1, &fmts, None),
        "PsoKey low-24 lookup must resolve shaders with generation >= 16"
    );

    // Also verify prewarm_uncompiled_scene_psos resolves gen >= 16 shaders from MaterialMeta.
    let mut scene = RetainedRenderScene::default();
    let mesh_id = scene
        .meshes
        .insert(MeshMeta {
            vertex_layout_id: 0,
            vertex_count: 3,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
        })
        .expect("insert mesh");
    let mat17 = scene
        .materials
        .insert(MaterialMeta {
            shader_program_id: shader_gen17,
            layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
            render_state_bits: 0,
            variant_flags: 0,
            queue: 1000,
            bind_group_generation: 0,
            dynamic_tex_refs: Vec::new(),
            param_bytes: Vec::new(),
            param_dirty: false,
        })
        .expect("insert mat17");
    scene.object_ids.push(1);
    scene.mesh_ids.push(mesh_id);
    scene.submesh_start.push(0);
    scene.submesh_count.push(1);
    scene.material_ids.push(mat17);
    scene.layer_masks.push(1);
    scene.obj_flags.push(1);
    scene.skin_slots.push(0);
    scene.queues.push(1000);
    scene.entity_orders.push(0);
    scene.local_aabb_min.push([-1.0; 3]);
    scene.local_aabb_max.push([1.0; 3]);
    scene.transforms.push([
        1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
    ]);
    scene.world_aabb_min.push([-1.0; 3]);
    scene.world_aabb_max.push([1.0; 3]);
    scene.draw_params.push([0.0; 8]);
    exec.observed_opaque_pass = Some((2, 1, fmts.clone(), None));

    let prewarmed = exec.prewarm_uncompiled_scene_psos(&scene, &mut pso_table);
    assert_eq!(
        prewarmed, 1,
        "prewarm must compile off-frustum shader with generation >= 16"
    );

    // Destroying the gen >= 16 shader must evict its compiled PSO cleanly.
    exec.destroy_shader_program(shader_gen16);
    assert!(
        !exec.has_compiled_render_pipeline(w16, pso16.slot_id, 1, &fmts, None),
        "destroy_shader_program must evict PSOs keyed by low-24 shader_id"
    );
}

#[cfg(not(any(target_arch = "wasm32", target_os = "ios", target_os = "android")))]
#[test]
fn pure_pool_retirement_runs_at_dispatch_but_new_allocations_still_pre_reclaim() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    if exec.backend_name.eq_ignore_ascii_case("gl") {
        return;
    }
    let ensure = |slot| {
        [
            (7 << 16) | u32::from(PHYS_ENSURE_POOL_TEX),
            slot,
            1 | (1 << 8), // RGBA8, single sample
            512,
            512,
            4 | (1 << 16), // four layers, one mip
            0x14,
        ]
    };
    let retire = |slot| [(2 << 16) | u32::from(PHYS_RETIRE_POOL_TEX), slot];
    let bytes = 512 * 512 * 4 * 4;
    let initial = [ensure(1), ensure(2)].concat();
    exec.execute_physical_stream(&initial, &[]).unwrap();
    assert_eq!(exec.pool_memory_bytes(), 2 * bytes);

    // ENSURE for a compatible live slot does not require any new allocation.
    let idle = [&ensure(1)[..], &retire(2)[..]].concat();
    assert_eq!(exec.pre_reclaim_resizing_pool_textures(&idle), (0, 0));
    assert_eq!(exec.pool_memory_bytes(), 2 * bytes);
    exec.execute_physical_stream(&idle, &[]).unwrap();
    assert_eq!(exec.pool_memory_bytes(), bytes);
    assert!(exec.pool_textures.contains_key(&1));
    assert!(!exec.pool_textures.contains_key(&2));

    // A fresh slot can overlap the old allocation even without an in-place resize.
    let mixed = [&ensure(3)[..], &retire(1)[..]].concat();
    assert_eq!(exec.pre_reclaim_resizing_pool_textures(&mixed), (1, bytes));
    assert_eq!(exec.pool_memory_bytes(), 0);
    exec.execute_physical_stream(&mixed, &[]).unwrap();
    assert_eq!(exec.pool_memory_bytes(), bytes);
    assert!(exec.pool_textures.contains_key(&3));
}

#[test]
fn pre_reclaim_resizing_pool_textures_frees_old_slots_before_realloc_and_skips_steady_frames() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let push_ensure_pool_tex =
        |cmds: &mut Vec<u32>, slot_id: u32, fmt_code: u8, width: u32, height: u32| {
            cmds.push((7u32 << 16) | (PHYS_ENSURE_POOL_TEX as u32));
            cmds.push(slot_id);
            cmds.push((fmt_code as u32) | (1u32 << 8)); // samples=1, is_3d=0
            cmds.push(width);
            cmds.push(height);
            cmds.push(1 | (1 << 16)); // layers=1, mips=1
            cmds.push(0x04 | 0x10); // TEXTURE_BINDING | RENDER_ATTACHMENT
        };

    // Frame 1: allocate two 512x512 RGBA16F pool textures (2 * 512 * 512 * 8 = 4 MiB).
    let mut cmds_hi = Vec::new();
    push_ensure_pool_tex(&mut cmds_hi, 1, 5, 512, 512);
    push_ensure_pool_tex(&mut cmds_hi, 2, 5, 512, 512);
    let _ = exec
        .execute_physical_stream(&cmds_hi, &[])
        .expect("frame hi");
    let hi_bytes = exec.pool_memory_bytes();
    assert_eq!(hi_bytes, 2 * 512 * 512 * 8);

    // Steady frame (identical spec): pre-reclaim must be a no-op with zero freed bytes.
    let (steady_reclaimed, steady_freed) = exec.pre_reclaim_resizing_pool_textures(&cmds_hi);
    assert_eq!(steady_reclaimed, 0);
    assert_eq!(steady_freed, 0);
    assert_eq!(exec.pool_memory_bytes(), hi_bytes);

    // Dynamic renderScale transition (512x512 -> 256x256): pre-reclaim must destroy both old
    // slots BEFORE execute_frame allocates the smaller replacements.
    let mut cmds_lo = Vec::new();
    push_ensure_pool_tex(&mut cmds_lo, 1, 5, 256, 256);
    push_ensure_pool_tex(&mut cmds_lo, 2, 5, 256, 256);
    let (resize_reclaimed, resize_freed) = exec.pre_reclaim_resizing_pool_textures(&cmds_lo);
    assert_eq!(resize_reclaimed, 2);
    assert_eq!(resize_freed, hi_bytes);
    assert_eq!(
        exec.pool_memory_bytes(),
        0,
        "old-resolution pool textures must be completely released before new allocations begin"
    );

    // Executing the resized frame allocates only the new 256x256 textures.
    let _ = exec
        .execute_physical_stream(&cmds_lo, &[])
        .expect("frame lo");
    assert_eq!(exec.pool_memory_bytes(), 2 * 256 * 256 * 8);
}

#[test]
fn planned_dynamic_scale_resize_reclaims_old_pool_before_allocating_new() {
    use forgeax_render_kernel_core::planner::{
        cmd_header, CMD_ACQUIRE_TEMP_TEX, CMD_BEGIN_RENDER_PASS, CMD_DEF_BINDING_SET,
        CMD_END_RENDER_PASS, TEMP_TEXTURE_TAG_BIT,
    };
    use forgeax_render_kernel_core::RenderKernelCore;

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let mut core = RenderKernelCore::new();

    let build_swapchain_frame = |w: u32, h: u32| -> Vec<u32> {
        let t1 = TEMP_TEXTURE_TAG_BIT | 1;
        let t2 = TEMP_TEXTURE_TAG_BIT | 2;
        let mut cmds = Vec::new();
        for tid in [t1, t2] {
            cmds.extend_from_slice(&[
                cmd_header(CMD_ACQUIRE_TEMP_TEX, 7),
                tid,
                5 | (1 << 8), // rgba16float
                w,
                h,
                1 | (1 << 16),
                0x14,
            ]);
        }
        // Pass 0 writes t1; Pass 1 reads t1 and writes t2; Pass 2 reads t2 into swapchain (0).
        cmds.extend_from_slice(&[
            cmd_header(CMD_BEGIN_RENDER_PASS, 11),
            0,
            1,
            t1,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
        ]);
        cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));
        cmds.extend_from_slice(&[
            cmd_header(CMD_BEGIN_RENDER_PASS, 11),
            1,
            1,
            t2,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
        ]);
        cmds.extend_from_slice(&[cmd_header(CMD_DEF_BINDING_SET, 6), 1, 1, 0, t1, 0]);
        cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));
        cmds.extend_from_slice(&[
            cmd_header(CMD_BEGIN_RENDER_PASS, 11),
            2,
            1,
            SURFACE_SWAPCHAIN_HANDLE,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
        ]);
        cmds.extend_from_slice(&[cmd_header(CMD_DEF_BINDING_SET, 6), 2, 1, 0, t2, 0]);
        cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));
        cmds
    };

    // Headless executor has no OS swapchain, so substitute a dummy output texture for the final
    // swapchain render pass after planning with SURFACE_SWAPCHAIN_HANDLE.
    exec.create_texture(
        9001,
        &NativeTextureDesc {
            width: 512,
            height: 512,
            format_code: 1, // Rgba8Unorm
            usage: 0x10 | 0x04,
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("headless-out".to_owned()),
            ..Default::default()
        },
        None,
    );
    let substitute_swapchain = |phys: &[u32]| -> Vec<u32> {
        phys.iter()
            .map(|&w| if w == SURFACE_SWAPCHAIN_HANDLE { 9001 } else { w })
            .collect()
    };

    // Frame 1 at 512x512 (simulating 0.90 scale): 2 * 512 * 512 * 8 = 4 MiB.
    core.begin_frame(1, 512, 512).unwrap();
    core.submit_frame(&build_swapchain_frame(512, 512)).unwrap();
    let _ = exec
        .execute_physical_stream(&substitute_swapchain(&core.resolved_phys_cmds), &[])
        .expect("frame 0.90");
    let bytes_090 = exec.pool_memory_bytes();
    assert_eq!(bytes_090, 2 * 512 * 512 * 8);

    // Frame 2 switches to 448x448 (simulating 0.80 scale): planner MUST recycle existing slot IDs
    // so pre_reclaim_resizing_pool_textures frees 100% of bytes_090 BEFORE allocating 448x448.
    core.begin_frame(2, 448, 448).unwrap();
    core.submit_frame(&build_swapchain_frame(448, 448)).unwrap();
    let exec_080 = substitute_swapchain(&core.resolved_phys_cmds);
    let (reclaimed, freed) = exec.pre_reclaim_resizing_pool_textures(&exec_080);
    assert_eq!(reclaimed, 2);
    assert_eq!(freed, bytes_090);
    assert_eq!(exec.pool_memory_bytes(), 0);

    let _ = exec
        .execute_physical_stream(&exec_080, &[])
        .expect("frame 0.80");
    assert_eq!(exec.pool_memory_bytes(), 2 * 448 * 448 * 8);
}

#[test]
fn mobile_pso_burst_reclaim_drops_compiled_shader_modules_immediately_but_keeps_uncompiled() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let wgsl = r#"
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(0.25, 0.5, 0.75, 1.0);
}
"#;
    for id in [11u32, 12u32] {
        exec.register_shader_program(
            id,
            NativeShaderProgramDesc {
                label: Some(format!("test.burst.{id}")),
                code: wgsl.to_owned(),
                ..Default::default()
            },
        )
        .expect("register shader");
    }
    exec.ensure_fullscreen_pipeline(11, 1);
    assert_eq!(exec.compiled_psos_this_frame, 1);

    let reclaimed = exec.reclaim_compiled_shader_modules_now();
    assert_eq!(reclaimed, 1);
    assert!(
        exec.shaders.get(&11).unwrap().module.is_none(),
        "compiled shader must release Naga/MTLLibrary IR immediately after burst"
    );
    assert!(
        exec.shaders.get(&12).unwrap().module.is_some(),
        "uncompiled off-frustum shader must stay hot until its first PSO is built"
    );
}

#[test]
fn mobile_live_shader_module_budget_caps_bulk_registrations_and_rebuilds_lazily() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let wgsl = r#"
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(0.5, 0.25, 0.75, 1.0);
}
"#;
    for id in 101u32..=112u32 {
        exec.register_shader_program(
            id,
            NativeShaderProgramDesc {
                label: Some(format!("test.cap.{id}")),
                code: wgsl.to_owned(),
                ..Default::default()
            },
        )
        .expect("register shader");
        let _ = exec.enforce_live_shader_module_budget(4, Some(id));
    }
    let live_count = exec.shaders.values().filter(|s| s.module.is_some()).count();
    assert!(
        live_count <= 4,
        "live ShaderModule budget must stay <= 4 across bulk registrations, got {live_count}"
    );
    // An evicted shader must still compile its PSO cleanly on demand via lazy WGSL rebuild.
    assert!(exec.shaders.get(&101).unwrap().module.is_none());
    exec.ensure_fullscreen_pipeline(101, 1);
    assert!(exec.shaders.get(&101).unwrap().fullscreen_pipeline.is_some());
}

#[test]
fn prewarm_stream_pipelines_with_reclaim_preserves_burst_count_and_drops_modules_intra_frame() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let wgsl = r#"
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(0.1, 0.8, 0.3, 1.0);
}
"#;
    for id in [201u32, 202u32, 203u32, 204u32] {
        exec.register_shader_program(
            id,
            NativeShaderProgramDesc {
                label: Some(format!("test.stream.{id}")),
                code: wgsl.to_owned(),
                ..Default::default()
            },
        )
        .expect("register shader");
    }
    // Build a physical stream with 4 PHYS_DRAW_FULLSCREEN commands targeting a pool RT.
    let mut cmds: Vec<u32> = Vec::new();
    // PHYS_ENSURE_POOL_TEX: slot 1, rgba8unorm (code 1), 16x16
    cmds.push(((7u32) << 16) | (PHYS_ENSURE_POOL_TEX as u32));
    cmds.push(1);
    cmds.push((1u32 << 8) | 1u32);
    cmds.push(16);
    cmds.push(16);
    cmds.push((1u32 << 16) | 1u32);
    cmds.push(0x10);
    // PHYS_BEGIN_RENDER_PASS: 1 color attachment (pool slot 1)
    let color_att_handle = TEMP_TEXTURE_TAG_BIT | 1;
    cmds.push(((11u32) << 16) | (PHYS_BEGIN_RENDER_PASS as u32));
    cmds.push(0);
    cmds.push(1);
    cmds.push(color_att_handle);
    cmds.push(0); // resolve
    cmds.push(0); // load/store
    cmds.push(0); // clear r
    cmds.push(0); // clear g
    cmds.push(0); // clear b
    cmds.push(0); // clear a
    cmds.push(0); // base mip/layer
    for id in [201u32, 202u32, 203u32, 204u32] {
        cmds.push(((3u32) << 16) | (PHYS_DRAW_FULLSCREEN as u32));
        cmds.push(id);
        cmds.push(0);
    }
    cmds.push(((1u32) << 16) | (PHYS_END_RENDER_PASS as u32));

    exec.compiled_psos_this_frame = 0;
    exec.prewarm_stream_pipelines_with_reclaim(&cmds, true)
        .expect("prewarm stream");
    assert_eq!(exec.compiled_psos_this_frame, 4);
    for id in [201u32, 202u32, 203u32, 204u32] {
        let s = exec.shaders.get(&id).unwrap();
        assert!(s.fullscreen_pipeline.is_some());
        assert!(
            s.module.is_none(),
            "shader {id} must drop ShaderModule immediately after its last PSO in the stream"
        );
    }

    // Also verify execute_physical_stream does NOT wipe compiled_psos_this_frame after prewarm.
    exec.register_shader_program(
        205,
        NativeShaderProgramDesc {
            label: Some("test.stream.205".to_owned()),
            code: wgsl.to_owned(),
            ..Default::default()
        },
    )
    .expect("register 205");
    // Replace shader 204 with 205 in the stream so execute_physical_stream compiles 1 new PSO.
    if let Some(pos) = cmds.iter().position(|&w| w == 204) {
        cmds[pos] = 205;
    }
    let _ = exec
        .execute_physical_stream(&cmds, &[])
        .expect("execute stream");
    assert_eq!(
        exec.compiled_psos_this_frame, 1,
        "execute_physical_stream must preserve compiled_psos_this_frame from prewarm_stream_pipelines"
    );
}

#[test]
fn trim_pool_textures_invalidates_frame_bg_cache() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let _ = exec.trim_pool_textures();
    assert_eq!(exec.gpu_resource_counts().frame_bg_cache_len, 0);
    assert_eq!(exec.pool_memory_bytes(), 0);
}

#[test]
fn should_sync_drain_before_rt_alloc_gates_mobile_render_targets_only() {
    let rt = wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING;
    let sampled_only = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST;
    assert!(WgpuKernelExecutor::should_sync_drain_before_rt_alloc(
        4 * 1024 * 1024,
        rt,
        true
    ));
    assert!(!WgpuKernelExecutor::should_sync_drain_before_rt_alloc(
        0, rt, true
    ));
    assert!(!WgpuKernelExecutor::should_sync_drain_before_rt_alloc(
        4 * 1024 * 1024,
        sampled_only,
        true
    ));
    assert!(!WgpuKernelExecutor::should_sync_drain_before_rt_alloc(
        4 * 1024 * 1024,
        rt,
        false
    ));
}

#[test]
fn texture_and_buffer_id_replacement_destroys_previous_gpu_resource_before_realloc() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let _ = exec.trim_pool_textures();
    assert_eq!(exec.pending_destroy_bytes, 0);

    // Replace a 256x256 RGBA8 texture (256 KiB) with a smaller 64x64 texture on the same ID.
    exec.create_texture(
        900,
        &NativeTextureDesc {
            width: 256,
            height: 256,
            format_code: 0,
            usage: 0x04 | 0x10,
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("test.replace-tex.old".to_owned()),
            ..Default::default()
        },
        None,
    );
    let bytes_old = exec.gpu_memory_bytes();
    exec.create_texture(
        900,
        &NativeTextureDesc {
            width: 64,
            height: 64,
            format_code: 0,
            usage: 0x04 | 0x10,
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("test.replace-tex.new".to_owned()),
            ..Default::default()
        },
        None,
    );
    assert!(exec.gpu_memory_bytes() < bytes_old);
    assert!(exec.pending_destroy_bytes >= 256 * 256 * 4);

    // Replace a 64 KiB buffer with a 4 KiB buffer on the same ID.
    let before_buf_destroy = exec.pending_destroy_bytes;
    exec.create_buffer(
        901,
        &NativeBufferDesc {
            size: 65536,
            usage: 0x40, // UNIFORM
            label: Some("test.replace-buf.old".to_owned()),
        },
        None,
    );
    exec.create_buffer(
        901,
        &NativeBufferDesc {
            size: 4096,
            usage: 0x40,
            label: Some("test.replace-buf.new".to_owned()),
        },
        None,
    );
    assert!(exec.pending_destroy_bytes >= before_buf_destroy + 65536);

    // Replace a dynamic texture on the same ID.
    let before_dyn_destroy = exec.pending_destroy_bytes;
    exec.create_dynamic_texture(902, 128, 128, 0);
    exec.create_dynamic_texture(902, 32, 32, 0);
    assert!(exec.pending_destroy_bytes >= before_dyn_destroy + 128 * 128 * 4);
}

#[test]
fn estimate_texture_vram_bytes_handles_block_compressed_formats_and_mip_chains() {
    // 1024x1024 ASTC 4x4 (16 bytes per 4x4 block = 1 byte/pixel): 1 MiB base, not 4 MiB.
    let astc_base = WgpuKernelExecutor::estimate_texture_vram_bytes(
        1024,
        1024,
        wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B4x4,
            channel: wgpu::AstcChannel::Unorm,
        },
        1,
        1,
        1,
        false,
    );
    assert_eq!(astc_base, 1024 * 1024);

    // 1024x1024 BC7 with full 11-level mip chain (~1.333 MiB).
    let bc7_mips = WgpuKernelExecutor::estimate_texture_vram_bytes(
        1024,
        1024,
        wgpu::TextureFormat::Bc7RgbaUnorm,
        1,
        11,
        1,
        false,
    );
    assert!(
        bc7_mips > 1024 * 1024 && bc7_mips < 1450 * 1024,
        "unexpected bc7 mip bytes: {bc7_mips}"
    );

    // 256x256 RGBA8 with 2 mips (256^2*4 + 128^2*4) x 6 cube faces.
    let rgba_cube = WgpuKernelExecutor::estimate_texture_vram_bytes(
        256,
        256,
        wgpu::TextureFormat::Rgba8Unorm,
        1,
        2,
        6,
        false,
    );
    assert_eq!(rgba_cube, ((256 * 256 + 128 * 128) * 4) * 6);
}

#[test]
fn evict_stale_psos_for_trim_reclaims_unreferenced_mobile_psos_and_preserves_active() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let wgsl = r#"
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(1.0, 0.0, 0.0, 1.0);
}
"#;
    for sid in [301u32, 302u32] {
        exec.register_shader_program(
            sid,
            NativeShaderProgramDesc {
                label: Some(format!("test.pso.{sid}")),
                code: wgsl.to_owned(),
                ..Default::default()
            },
        )
        .expect("register shader");
    }
    // Create one dummy RenderPipeline to insert into pso_by_key & sparse pso_by_slot.
    let shader = exec
        .device
        .create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("test.pso.dummy"),
            source: wgpu::ShaderSource::Wgsl(wgsl.into()),
        });
    let mk_pso = |frame: u64| PsoEntry {
        pipeline: exec
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("test.pso.dummy"),
                layout: None,
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs_main"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &[],
                },
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some("fs_main"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba8Unorm,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            }),
        is_4bgl: false,
        has_custom_mat_layout: false,
        custom_mat_layout_idx: None,
        color_formats: vec![wgpu::TextureFormat::Rgba8Unorm],
        depth_format: None,
        last_used_frame: std::sync::Arc::new(std::sync::atomic::AtomicU64::new(frame)),
    };

    let key_301 = [0, 301u32, 0, 0];
    let key_302 = [0, 302u32, 0, 0];
    let e301 = mk_pso(10);
    let e302 = mk_pso(100);
    exec.pso_by_key.insert(key_301, e301.clone());
    exec.pso_by_key.insert(key_302, e302.clone());
    // Sparse high slot index (90) must NOT inflate live_pso_count()!
    exec.set_pso_slot(90, 1, e302);
    assert_eq!(exec.pso_by_slot.len(), 91);
    assert_eq!(exec.live_pso_count(), 2);

    // Attach a live material only to shader 302 so shader 301 is unreferenced and idle (age 90 >= 60).
    exec.create_material(
        1,
        &crate::types::NativeMaterialDesc {
            shader_program_id: 302,
            layout_family_id: 2,
            render_state_bits: 0,
            variant_flags: 0,
            queue: 0,
            base_color_texture_id: None,
            normal_texture_id: None,
            metallic_roughness_texture_id: None,
            emissive_texture_id: None,
            occlusion_texture_id: None,
            sampler_id: None,
            dynamic_texture_ids: Vec::new(),
            custom_bindings: Vec::new(),
            label: Some("test.mat.302".to_owned()),
        },
        &[0u8; 16],
    );
    exec.executed_frame_count = 100;

    // Desktop keeps both live-shader PSOs while clearing sparse pso_by_slot mirror.
    assert_eq!(exec.evict_stale_psos_for_trim(false), 0);
    assert_eq!(exec.pso_by_slot.len(), 0);
    assert_eq!(exec.live_pso_count(), 2);

    // Mobile evicts stale unreferenced shader 301 PSO, keeps live-material shader 302 PSO.
    assert_eq!(exec.evict_stale_psos_for_trim(true), 1);
    assert_eq!(exec.live_pso_count(), 1);
    assert!(exec.pso_by_key.contains_key(&key_302));

    // Once all scene materials are destroyed (scene leave), mobile evicts remaining scene PSOs.
    exec.destroy_material(1);
    assert_eq!(exec.evict_stale_psos_for_trim(true), 1);
    assert_eq!(exec.live_pso_count(), 0);
}

#[test]
fn should_sync_drain_post_trim_frame_bounds_first_two_mobile_frames_only() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    exec.mobile_post_trim_sync_frames = 2;
    assert!(!exec.should_sync_drain_post_trim_frame(false));
    assert_eq!(exec.mobile_post_trim_sync_frames, 2);
    assert!(exec.should_sync_drain_post_trim_frame(true));
    assert!(exec.should_sync_drain_post_trim_frame(true));
    assert!(!exec.should_sync_drain_post_trim_frame(true));
}

#[test]
fn recycled_pool_slot_reallocates_when_new_usage_adds_texture_binding() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let make_ensure_cmd = |slot_id: u32, usage_bits: u32| -> Vec<u32> {
        vec![
            ((7u32) << 16) | (PHYS_ENSURE_POOL_TEX as u32),
            slot_id,
            (1u32 << 8) | 1u32, // rgba8unorm (code 1), 1 sample
            64,
            64,
            (1u32 << 16) | 1u32, // 1 mip, 1 layer
            usage_bits,
        ]
    };

    // Frame 1: create slot 7 as render-only (no TEXTURE_BINDING).
    let render_only = wgpu::TextureUsages::RENDER_ATTACHMENT.bits();
    let frame1 = make_ensure_cmd(7, render_only);
    exec.execute_physical_stream(&frame1, &[])
        .expect("frame1 ensure pool tex");
    let tex1 = exec.pool_textures.get(&7).expect("slot 7 allocated");
    assert!(!tex1
        .texture
        .usage()
        .contains(wgpu::TextureUsages::TEXTURE_BINDING));

    // Frame 2: same (w, h, format, samples) recycled in place, now requiring TEXTURE_BINDING.
    let sampled =
        (wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING).bits();
    let frame2 = make_ensure_cmd(7, sampled);
    let (freed_count, _) = exec.pre_reclaim_resizing_pool_textures(&frame2);
    assert_eq!(
        freed_count, 1,
        "pre_reclaim_resizing_pool_textures must retire stale slot missing TEXTURE_BINDING"
    );
    exec.execute_physical_stream(&frame2, &[])
        .expect("frame2 ensure pool tex with TEXTURE_BINDING");
    let tex2 = exec.pool_textures.get(&7).expect("slot 7 reallocated");
    assert!(
        tex2.texture
            .usage()
            .contains(wgpu::TextureUsages::TEXTURE_BINDING),
        "reallocated pool texture must include TEXTURE_BINDING"
    );

    // Frame 3: requesting a subset usage (render-only) reuses the existing superset texture in place.
    let (freed_subset, _) = exec.pre_reclaim_resizing_pool_textures(&frame1);
    assert_eq!(
        freed_subset, 0,
        "subset usage must not thrash superset pool texture"
    );
}

#[test]
fn split_stream_draw_compiles_only_split_pso_and_skips_unused_interleaved_pso() {
    use crate::types::{NativeMeshVertexStreamDesc, NativeVertexAttribute, NativeVertexBufferLayout};
    use forgeax_render_kernel_core::planner::{
        PHYS_BEGIN_RENDER_PASS, PHYS_DRAW, PHYS_END_RENDER_PASS, PHYS_SET_BIND_GROUP,
        PHYS_SET_PSO, PHYS_SET_VB, TEMP_TEXTURE_TAG_BIT,
    };
    use forgeax_render_kernel_core::pso::{
        BGL_SLOT_MATERIAL, PsoKey, PsoStatus, PsoTable, LAYOUT_FAMILY_SCENE_4BGL,
        PASS_TAG_FORWARD_OPAQUE,
    };
    use forgeax_render_kernel_core::scene::{MaterialMeta, MeshMeta, RetainedRenderScene};

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };

    const SPLIT_TEST_WGSL: &str = r#"
struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) color: vec3<f32>,
};
@vertex
fn vs_main(@location(0) pos: vec3<f32>, @location(1) color: vec3<f32>) -> VsOut {
    var out: VsOut;
    out.pos = vec4<f32>(pos, 1.0);
    out.color = color;
    return out;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return vec4<f32>(in.color, 1.0);
}
"#;

    let mk_shader = |label: &str| NativeShaderProgramDesc {
        code: SPLIT_TEST_WGSL.to_owned(),
        vertex_entry_point: Some("vs_main".to_owned()),
        fragment_entry_point: Some("fs_main".to_owned()),
        compute_entry_point: None,
        layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
        custom_material_layout: None,
        vertex_buffer_layouts: vec![NativeVertexBufferLayout {
            array_stride: 24,
            step_mode: Some("vertex".to_owned()),
            attributes: vec![
                NativeVertexAttribute {
                    format: "float32x3".to_owned(),
                    offset: 0,
                    shader_location: 0,
                },
                NativeVertexAttribute {
                    format: "float32x3".to_owned(),
                    offset: 12,
                    shader_location: 1,
                },
            ],
        }],
        color_formats: vec!["rgba8unorm".to_owned()],
        color_targets: Vec::new(),
        depth_format: None,
        depth_stencil: None,
        sample_count: 1,
        alpha_to_coverage: None,
        blend_mode: None,
        blend_state: None,
        cull_mode: None,
        front_face: None,
        primitive_topology: Some("triangle-list".to_owned()),
        label: Some(label.to_owned()),
        ..Default::default()
    };

    exec.register_shader_program(201, mk_shader("test.split.201"))
        .expect("register shader 201");
    exec.register_shader_program(202, mk_shader("test.split.202"))
        .expect("register shader 202");
    exec.create_material(
        1,
        &crate::types::NativeMaterialDesc {
            shader_program_id: 201,
            layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
            render_state_bits: 0,
            variant_flags: 0,
            queue: 1000,
            base_color_texture_id: None,
            normal_texture_id: None,
            metallic_roughness_texture_id: None,
            emissive_texture_id: None,
            occlusion_texture_id: None,
            sampler_id: None,
            dynamic_texture_ids: Vec::new(),
            custom_bindings: Vec::new(),
            label: Some("test.split.mat.1".to_owned()),
        },
        &[0u8; 16],
    );

    // Split-stream mesh 100: stream 0 = fullscreen triangle positions, stream 1 = green color.
    let split_floats: [f32; 18] = [
        -1.0, -1.0, 0.0, 3.0, -1.0, 0.0, -1.0, 3.0, 0.0, // positions (offset 0, size 36)
        0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, // green colors (offset 36, size 36)
    ];
    let f32s_to_bytes = |vals: &[f32]| -> Vec<u8> {
        vals.iter().flat_map(|f| f.to_le_bytes()).collect()
    };
    let split_bytes = f32s_to_bytes(&split_floats);
    let make_vb = |ex: &WgpuKernelExecutor, bytes: &[u8], label: &str| {
        let buf = ex.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: bytes.len() as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        ex.queue.write_buffer(&buf, 0, bytes);
        buf
    };
    let split_streams = vec![
        NativeMeshVertexStreamDesc {
            offset: 0,
            size: 36,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 0,
            }],
        },
        NativeMeshVertexStreamDesc {
            offset: 36,
            size: 36,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 1,
            }],
        },
    ];
    let vb100 = make_vb(&exec, &split_bytes, "test.split.vb.100");
    exec.register_mesh_buffers(100, vb100, None);
    exec.set_mesh_vertex_streams(100, split_streams.clone());
    let vb101 = make_vb(&exec, &split_bytes, "test.split.vb.101");
    exec.register_mesh_buffers(101, vb101, None);
    exec.set_mesh_vertex_streams(101, split_streams);

    // Interleaved mesh 200: pos + red color packed into 24-byte stride.
    let interleaved_floats: [f32; 18] = [
        -1.0, -1.0, 0.0, 1.0, 0.0, 0.0, // v0
        3.0, -1.0, 0.0, 1.0, 0.0, 0.0, // v1
        -1.0, 3.0, 0.0, 1.0, 0.0, 0.0, // v2
    ];
    let interleaved_bytes = f32s_to_bytes(&interleaved_floats);
    let vb200 = make_vb(&exec, &interleaved_bytes, "test.interleaved.vb.200");
    exec.register_mesh_buffers(200, vb200, None);

    let mut pso_table = PsoTable::default();
    let pso_key = PsoKey::pack(
        201,
        0,
        1,
        PASS_TAG_FORWARD_OPAQUE,
        LAYOUT_FAMILY_SCENE_4BGL,
        0,
        0,
    );
    let pso_slot = pso_table.get_or_admit(pso_key, PsoStatus::Ready).slot_id;
    let w = pso_key.to_u32x4();

    let build_draw_stream = |mesh_id: u32| -> Vec<u32> {
        let mut cmds: Vec<u32> = Vec::new();
        let usage =
            (wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC).bits();
        cmds.push((7u32 << 16) | (PHYS_ENSURE_POOL_TEX as u32));
        cmds.push(1); // slot 1
        cmds.push((1u32 << 8) | 1u32); // rgba8unorm (1), 1 sample
        cmds.push(8);
        cmds.push(8);
        cmds.push((1u32 << 16) | 1u32);
        cmds.push(usage);

        // PHYS_BEGIN_RENDER_PASS: 1 color attachment (8 words), no depth -> total 11 words.
        cmds.push((11u32 << 16) | (PHYS_BEGIN_RENDER_PASS as u32));
        cmds.push(1); // pass_id
        cmds.push(1); // color_count=1, has_depth=0
        cmds.push(TEMP_TEXTURE_TAG_BIT | 1); // pool slot 1
        cmds.push(0); // resolve_handle
        cmds.push(0); // mip=0, layer=0
        cmds.push(0); // load=clear, store=store
        cmds.push(0.0f32.to_bits());
        cmds.push(0.0f32.to_bits());
        cmds.push(0.0f32.to_bits());
        cmds.push(1.0f32.to_bits());

        cmds.push((6u32 << 16) | (PHYS_SET_PSO as u32));
        cmds.extend_from_slice(&w);
        cmds.push(pso_slot);

        cmds.push((3u32 << 16) | (PHYS_SET_BIND_GROUP as u32));
        cmds.push(BGL_SLOT_MATERIAL);
        cmds.push(1); // material id 1

        cmds.push((4u32 << 16) | (PHYS_SET_VB as u32));
        cmds.push(0); // slot 0, mesh id
        cmds.push(mesh_id);
        cmds.push(0); // offset 0

        cmds.push((5u32 << 16) | (PHYS_DRAW as u32));
        cmds.push(3); // vertex_count
        cmds.push(1); // instance_count
        cmds.push(0); // first_vertex
        cmds.push(0); // first_instance

        cmds.push((1u32 << 16) | (PHYS_END_RENDER_PASS as u32));
        cmds
    };

    // Frame 1: split-stream draw must compile ONLY the split-stream variant, never an interleaved PSO.
    let split_stream = build_draw_stream(100);
    let draws = exec
        .execute_physical_stream(&split_stream, &[])
        .expect("execute split-stream draw");
    assert_eq!(draws, 1, "split-stream draw must execute");
    assert_eq!(
        exec.compiled_psos_this_frame, 1,
        "split-stream draw must compile exactly 1 PSO (no unused interleaved copy)"
    );
    assert_eq!(
        exec.live_pso_count(),
        1,
        "only the split-stream PSO may exist in executor caches"
    );
    let fmts = vec![wgpu::TextureFormat::Rgba8Unorm];
    assert!(
        !exec.has_compiled_render_pipeline(w, pso_slot, 1, &fmts, None),
        "unused interleaved PSO must not be compiled for split-stream-only draws"
    );
    assert!(exec.pso_by_key.is_empty() && exec.pso_by_key_fmt.is_empty());
    assert!(
        exec.resolve_any_split_stream_pso_for_pass(w[0], w[1], w[2], w[3], 1, &fmts, None)
            .is_some(),
        "split-stream PSO variant must be cached"
    );
    let (_, _, pixels) = exec
        .readback_pool_texture(1)
        .expect("readback split-stream RT");
    let center = (4 * 8 + 4) * 4;
    assert!(
        pixels[center] < 8 && pixels[center + 1] > 240 && pixels[center + 2] < 8,
        "expected green split-stream pixel, got {:?}",
        &pixels[center..center + 4]
    );

    // Flush prewarm on a scene with split-stream meshes must skip the already-compiled split PSO
    // and prewarm off-frustum split-stream meshes as split PSOs (zero interleaved PSOs).
    let mut scene = RetainedRenderScene::default();
    let m100 = scene
        .meshes
        .insert(MeshMeta {
            vertex_layout_id: 0,
            vertex_count: 3,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
        })
        .expect("insert mesh meta 1");
    let m101 = scene
        .meshes
        .insert(MeshMeta {
            vertex_layout_id: 0,
            vertex_count: 3,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
        })
        .expect("insert mesh meta 2");
    // Align executor split streams with scene mesh handles.
    let s100 = exec.meshes.vertex_streams.get(&100).cloned().unwrap();
    let vb_m100 = make_vb(&exec, &split_bytes, "test.scene.vb.m100");
    exec.register_mesh_buffers(m100, vb_m100, None);
    exec.set_mesh_vertex_streams(m100, s100.clone());
    let vb_m101 = make_vb(&exec, &split_bytes, "test.scene.vb.m101");
    exec.register_mesh_buffers(m101, vb_m101, None);
    exec.set_mesh_vertex_streams(m101, s100);
    let mat201 = scene
        .materials
        .insert(MaterialMeta {
            shader_program_id: 201,
            layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
            render_state_bits: 0,
            variant_flags: 0,
            queue: 1000,
            bind_group_generation: 0,
            dynamic_tex_refs: Vec::new(),
            param_bytes: Vec::new(),
            param_dirty: false,
        })
        .expect("insert mat201");
    let mat202 = scene
        .materials
        .insert(MaterialMeta {
            shader_program_id: 202,
            layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
            render_state_bits: 0,
            variant_flags: 0,
            queue: 1000,
            bind_group_generation: 0,
            dynamic_tex_refs: Vec::new(),
            param_bytes: Vec::new(),
            param_dirty: false,
        })
        .expect("insert mat202");
    for (oid, mid, mat_id) in [(1u32, m100, mat201), (2u32, m101, mat202)] {
        scene.object_ids.push(oid);
        scene.mesh_ids.push(mid);
        scene.submesh_start.push(0);
        scene.submesh_count.push(1);
        scene.material_ids.push(mat_id);
        scene.layer_masks.push(1);
        scene.obj_flags.push(1);
        scene.skin_slots.push(0);
        scene.queues.push(1000);
        scene.entity_orders.push(0);
        scene.local_aabb_min.push([-1.0; 3]);
        scene.local_aabb_max.push([1.0; 3]);
        scene.transforms.push([
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ]);
        scene.world_aabb_min.push([-1.0; 3]);
        scene.world_aabb_max.push([1.0; 3]);
        scene.draw_params.push([0.0; 8]);
    }
    let prewarmed = exec.prewarm_uncompiled_scene_psos(&scene, &mut pso_table);
    assert_eq!(
        prewarmed, 1,
        "prewarm must skip already-compiled split shader 201 and compile only off-frustum split shader 202"
    );
    assert!(
        exec.pso_by_key.is_empty() && exec.pso_by_key_fmt.is_empty(),
        "prewarm of split-stream scene meshes must not compile unused interleaved PSOs"
    );

    // Frame 2: drawing an interleaved mesh with the same PSO lazily compiles the interleaved PSO.
    let interleaved_stream = build_draw_stream(200);
    let draws2 = exec
        .execute_physical_stream(&interleaved_stream, &[])
        .expect("execute interleaved draw");
    assert_eq!(draws2, 1, "interleaved draw must execute");
    assert_eq!(
        exec.compiled_psos_this_frame, 1,
        "interleaved PSO must compile on first interleaved draw"
    );
    assert!(
        exec.has_compiled_render_pipeline(w, pso_slot, 1, &fmts, None),
        "interleaved PSO must now be cached"
    );
    let (_, _, pixels2) = exec
        .readback_pool_texture(1)
        .expect("readback interleaved RT");
    assert!(
        pixels2[center] > 240 && pixels2[center + 1] < 8 && pixels2[center + 2] < 8,
        "expected red interleaved pixel, got {:?}",
        &pixels2[center..center + 4]
    );
}

#[test]
fn upload_frame_uniforms_ring_growth_invalidates_forward_shadow_project_view_bgs() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let initial = vec![0u8; 3072];
    exec.upload_frame_uniforms_ring(&initial);
    if let Some(ref mut s4) = exec.scene_4bgl {
        s4.upload_frame_uniforms(&exec.device, &mut exec.frame_uploads, None, &initial);
    }
    let idx = {
        let Some(ref mut s4) = exec.scene_4bgl else {
            return;
        };
        let u_buf = exec
            .frame_uniform_buffer
            .as_ref()
            .expect("frame_uniform_buffer initialized");
        s4.get_or_create_forward_shadow_project_view_bg_idx(
            &exec.device,
            1,
            None,
            0,
            None,
            0,
            None,
            u_buf,
            256,
        )
    };
    assert!(idx.is_some(), "forward shadow project view bg should cache");
    assert_eq!(
        exec.scene_4bgl
            .as_ref()
            .expect("scene_4bgl")
            .forward_shadow_project_view_bg_count(),
        1
    );

    // Cross 4096 bytes so `kernel.frame-uniform-ring` destroys and reallocates its buffer while
    // `scene_4bgl.frame_uniform_buf` (which already grew past 4096 due to VIEW_BINDING_SIZE
    // headroom) does NOT reallocate.
    let grown = vec![0u8; 4608];
    exec.upload_frame_uniforms_ring(&grown);
    if let Some(ref mut s4) = exec.scene_4bgl {
        s4.upload_frame_uniforms(&exec.device, &mut exec.frame_uploads, None, &grown);
    }
    assert_eq!(
        exec.scene_4bgl
            .as_ref()
            .expect("scene_4bgl")
            .forward_shadow_project_view_bg_count(),
        0,
        "growing kernel.frame-uniform-ring must invalidate cached forward_shadow_project_view_bgs"
    );
    exec.frame_uploads.flush_via_queue(&exec.queue);
}

#[test]
fn frame_batch_defers_view_ring_destruction_until_end_frame_batch() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    if exec.scene_4bgl.is_none() {
        return;
    }

    // Begin a nested frame batch and execute sub-frame 1 with a small uniform payload that
    // fits within the initial 4096-byte `kernel.4bgl.view-ring` buffer. Sub-frame 1's recorded
    // CommandBuffer stages a copy into that initial buffer.
    exec.begin_frame_batch();
    exec.begin_frame_batch();
    let small_uniforms = vec![1u8; 512];
    exec.execute_physical_stream(&[], &small_uniforms)
        .expect("sub-frame 1 inside batch");
    assert_eq!(exec.frame_batch.command_buffers.len(), 1);
    assert!(
        exec.frame_batch.deferred_destroy_buffers.is_empty(),
        "initial sub-frame should not have replaced view-ring"
    );

    // Sub-frame 2 grows `uniform_data` past `kernel.4bgl.view-ring`'s initial 4096-byte capacity
    // (and `kernel.frame-uniform-ring`), forcing both buffers to reallocate. Their old buffers
    // MUST be deferred rather than destroyed while sub-frame 1's CommandBuffer is still pending.
    let large_uniforms = vec![2u8; 8192];
    exec.execute_physical_stream(&[], &large_uniforms)
        .expect("sub-frame 2 inside batch");
    assert_eq!(exec.frame_batch.command_buffers.len(), 2);
    assert!(
        exec.frame_batch.deferred_destroy_buffers.len() >= 2,
        "expected both kernel.frame-uniform-ring and kernel.4bgl.view-ring replacements to be deferred, got {}",
        exec.frame_batch.deferred_destroy_buffers.len()
    );

    // Inner `end_frame_batch` decrements depth without submitting or destroying deferred buffers.
    exec.end_frame_batch();
    assert_eq!(exec.frame_batch.depth, 1);
    assert_eq!(exec.frame_batch.command_buffers.len(), 2);
    assert!(exec.frame_batch.deferred_destroy_buffers.len() >= 2);

    // Outer `end_frame_batch` submits both command buffers cleanly without validation errors
    // (no "used in submit while destroyed"), then destroys and drains deferred buffers.
    let val_scope = exec
        .device
        .push_error_scope(wgpu::ErrorFilter::Validation);
    exec.end_frame_batch();
    exec.poll_device_sync();
    let validation_err = pollster::block_on(val_scope.pop());
    assert!(
        validation_err.is_none(),
        "end_frame_batch submit must not raise GPU validation errors after view-ring growth: {validation_err:?}"
    );
    assert_eq!(exec.frame_batch.depth, 0);
    assert!(exec.frame_batch.command_buffers.is_empty());
    assert!(exec.frame_batch.deferred_destroy_buffers.is_empty());
}

#[test]
fn update_texture_in_place_preserves_bind_groups_and_reallocates_on_resize() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let desc_same = NativeTextureDesc {
        width: 16,
        height: 16,
        format_code: 1, // Rgba8Unorm
        usage: 0x04 | 0x02,
        mip_level_count: 1,
        array_layer_count: 1,
        sample_count: 1,
        dimension: None,
        update_texture_id: Some(777),
        prefilter_env_cubemap: false,
        prefilter_blur_sigma: 0.0,
        label: Some("test.inplace-tex".to_owned()),
    };
    let red = [255u8, 0, 0, 255].repeat(256);
    exec.create_texture(777, &desc_same, Some(&red));
    let before_destroy = exec.pending_destroy_bytes;

    // Seed a dummy frame bind-group cache entry so we can detect invalidation.
    let dummy_bgl = exec
        .device
        .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("test.inplace-bgl"),
            entries: &[],
        });
    let dummy_bg = exec.device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("test.inplace-bg"),
        layout: &dummy_bgl,
        entries: &[],
    });
    exec.frame_bg_cache.push(dummy_bg);
    assert_eq!(exec.gpu_resource_counts().frame_bg_cache_len, 1);

    // Same-descriptor update must upload in place with zero GPU destroy and zero BG invalidation.
    let green = [0u8, 255, 0, 255].repeat(256);
    assert!(
        exec.update_texture_in_place(777, &desc_same, Some(&green)),
        "matching descriptor must update texture in-place"
    );
    assert_eq!(
        exec.pending_destroy_bytes, before_destroy,
        "in-place texture update must not destroy old GPU texture"
    );
    assert_eq!(
        exec.gpu_resource_counts().frame_bg_cache_len,
        1,
        "in-place texture update must not invalidate frame_bg_cache"
    );
    let tex_after = exec.textures.get(&777).expect("tex 777 still live");
    assert!(tex_after.avg_linear_rgb[1] > 0.5 && tex_after.avg_linear_rgb[0] < 0.1);

    // Resized descriptor must fall back to reallocation, invalidating frame_bg_cache cleanly.
    let desc_resized = NativeTextureDesc {
        width: 32,
        height: 16,
        ..desc_same
    };
    let blue = [0u8, 0, 255, 255].repeat(512);
    assert!(
        !exec.update_texture_in_place(777, &desc_resized, Some(&blue)),
        "resized descriptor must reallocate"
    );
    assert_eq!(
        exec.gpu_resource_counts().frame_bg_cache_len,
        0,
        "reallocated texture must invalidate frame_bg_cache"
    );
    assert!(exec.pending_destroy_bytes > before_destroy);
    assert_eq!(exec.textures.get(&777).unwrap().width, 32);
}

#[test]
fn render_state_bits_decode_depth_compare_blend_and_alpha_to_coverage() {
    use super::executor_pipelines::{
        decode_render_state_alpha_to_coverage, decode_render_state_blend,
        decode_render_state_depth_compare, texture_format_has_alpha,
    };
    use forgeax_render_kernel_core::pso::{
        PASS_TAG_FORWARD_OPAQUE, PASS_TAG_SHADOW_DEPTH, RENDER_STATE_ADDITIVE_BLEND,
        RENDER_STATE_ALPHA_BLEND, RENDER_STATE_ALPHA_TO_COVERAGE, RENDER_STATE_DEPTH_ALWAYS,
        RENDER_STATE_DEPTH_EQUAL, RENDER_STATE_DEPTH_GREATER, RENDER_STATE_DEPTH_GREATER_EQUAL,
        RENDER_STATE_DEPTH_LESS, RENDER_STATE_DEPTH_LESS_EQUAL, RENDER_STATE_DEPTH_WRITE,
        RENDER_STATE_MULTIPLICATIVE_BLEND, RENDER_STATE_PREMULTIPLIED_BLEND,
    };

    // Legacy 0 default uses Reverse-Z GreaterEqual for both forward and shadow passes.
    assert_eq!(
        decode_render_state_depth_compare(0, PASS_TAG_FORWARD_OPAQUE),
        wgpu::CompareFunction::GreaterEqual
    );
    assert_eq!(
        decode_render_state_depth_compare(0, PASS_TAG_SHADOW_DEPTH),
        wgpu::CompareFunction::GreaterEqual
    );

    // Explicit 3-bit depth compare decoding.
    assert_eq!(
        decode_render_state_depth_compare(
            RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_LESS_EQUAL,
            PASS_TAG_FORWARD_OPAQUE
        ),
        wgpu::CompareFunction::LessEqual
    );
    assert_eq!(
        decode_render_state_depth_compare(RENDER_STATE_DEPTH_GREATER_EQUAL, PASS_TAG_FORWARD_OPAQUE),
        wgpu::CompareFunction::GreaterEqual
    );
    assert_eq!(
        decode_render_state_depth_compare(RENDER_STATE_DEPTH_LESS, PASS_TAG_FORWARD_OPAQUE),
        wgpu::CompareFunction::Less
    );
    assert_eq!(
        decode_render_state_depth_compare(RENDER_STATE_DEPTH_ALWAYS, PASS_TAG_FORWARD_OPAQUE),
        wgpu::CompareFunction::Always
    );
    assert_eq!(
        decode_render_state_depth_compare(RENDER_STATE_DEPTH_EQUAL, PASS_TAG_FORWARD_OPAQUE),
        wgpu::CompareFunction::Equal
    );
    assert_eq!(
        decode_render_state_depth_compare(RENDER_STATE_DEPTH_GREATER, PASS_TAG_FORWARD_OPAQUE),
        wgpu::CompareFunction::Greater
    );

    // Blend state decoding: none, alpha, additive, premultiplied, multiplicative.
    assert!(decode_render_state_blend(RENDER_STATE_DEPTH_WRITE).is_none());
    assert_eq!(
        decode_render_state_blend(RENDER_STATE_ALPHA_BLEND),
        Some(wgpu::BlendState::ALPHA_BLENDING)
    );
    let additive = decode_render_state_blend(RENDER_STATE_ADDITIVE_BLEND).expect("additive");
    assert_eq!(additive.color.src_factor, wgpu::BlendFactor::SrcAlpha);
    assert_eq!(additive.color.dst_factor, wgpu::BlendFactor::One);

    let premul = decode_render_state_blend(RENDER_STATE_PREMULTIPLIED_BLEND).expect("premul");
    assert_eq!(premul.color.src_factor, wgpu::BlendFactor::One);
    assert_eq!(premul.color.dst_factor, wgpu::BlendFactor::OneMinusSrcAlpha);
    assert_eq!(premul.color.operation, wgpu::BlendOperation::Add);
    assert_eq!(premul.alpha.src_factor, wgpu::BlendFactor::One);
    assert_eq!(premul.alpha.dst_factor, wgpu::BlendFactor::OneMinusSrcAlpha);
    assert_eq!(premul.alpha.operation, wgpu::BlendOperation::Add);

    let mult = decode_render_state_blend(RENDER_STATE_MULTIPLICATIVE_BLEND).expect("multiply");
    assert_eq!(mult.color.src_factor, wgpu::BlendFactor::Zero);
    assert_eq!(mult.color.dst_factor, wgpu::BlendFactor::Src);
    assert_eq!(mult.color.operation, wgpu::BlendOperation::Add);
    assert_eq!(mult.alpha.src_factor, wgpu::BlendFactor::Zero);
    assert_eq!(mult.alpha.dst_factor, wgpu::BlendFactor::One);
    assert_eq!(mult.alpha.operation, wgpu::BlendOperation::Add);

    // Alpha-to-coverage requires sample_count > 1 and preserves shader.desc.alpha_to_coverage.
    assert!(!decode_render_state_alpha_to_coverage(
        RENDER_STATE_ALPHA_TO_COVERAGE,
        None,
        1
    ));
    assert!(decode_render_state_alpha_to_coverage(
        RENDER_STATE_ALPHA_TO_COVERAGE,
        None,
        4
    ));
    assert!(decode_render_state_alpha_to_coverage(0, Some(true), 4));
    assert!(!decode_render_state_alpha_to_coverage(0, Some(true), 1));

    // WebGPU requires color target[0] to carry a non-integer alpha channel for alphaToCoverage.
    assert!(texture_format_has_alpha(wgpu::TextureFormat::Rgba8Unorm));
    assert!(texture_format_has_alpha(wgpu::TextureFormat::Bgra8Unorm));
    assert!(texture_format_has_alpha(wgpu::TextureFormat::Rgba16Float));
    assert!(texture_format_has_alpha(wgpu::TextureFormat::Rgb10a2Unorm));
    assert!(!texture_format_has_alpha(wgpu::TextureFormat::Rg11b10Ufloat));
    assert!(!texture_format_has_alpha(wgpu::TextureFormat::R32Uint));
    assert!(!texture_format_has_alpha(wgpu::TextureFormat::Rgba8Uint));
    assert!(!texture_format_has_alpha(wgpu::TextureFormat::Depth32Float));
}

#[test]
fn supports_compute_and_scene_4bgl_caps_accuracy_on_limited_devices() {
    let default_limits = wgpu::Limits::default();
    let webgl2_limits = wgpu::Limits::downlevel_webgl2_defaults();
    let downlevel_limits = wgpu::Limits::downlevel_defaults();

    // Full WebGPU adapter + limits.
    assert!(WgpuKernelExecutor::supports_compute_for_caps(
        Some(wgpu::DownlevelFlags::all()),
        &default_limits
    ));
    assert!(WgpuKernelExecutor::supports_scene_4bgl_for_caps(
        Some(wgpu::DownlevelFlags::all()),
        &default_limits,
        None,
        None
    ));

    // WebGL2 adapter (no COMPUTE_SHADERS, max_compute_workgroups_per_dimension == 0).
    assert!(!WgpuKernelExecutor::supports_compute_for_caps(
        Some(wgpu::DownlevelFlags::empty()),
        &webgl2_limits
    ));
    // Even without an adapter handle, zero workgroup limit reports supports_compute == false.
    assert!(!WgpuKernelExecutor::supports_compute_for_caps(
        None,
        &webgl2_limits
    ));
    // Downlevel missing COMPUTE_SHADERS flag must report false even if limit > 0.
    assert!(!WgpuKernelExecutor::supports_compute_for_caps(
        Some(wgpu::DownlevelFlags::VERTEX_STORAGE),
        &default_limits
    ));

    // GLES 3.1/3.2: compute supported, vertex storage unsupported -> compute=true, 4bgl=false.
    assert!(WgpuKernelExecutor::supports_compute_for_caps(
        Some(wgpu::DownlevelFlags::COMPUTE_SHADERS),
        &downlevel_limits
    ));
    assert!(!WgpuKernelExecutor::supports_scene_4bgl_for_caps(
        Some(wgpu::DownlevelFlags::COMPUTE_SHADERS | wgpu::DownlevelFlags::FRAGMENT_STORAGE),
        &default_limits,
        None,
        None
    ));

    // Stage-specific WebGPU compatibility limits: vertex needs >= 4 SSBOs, fragment needs >= 6.
    assert!(!WgpuKernelExecutor::supports_scene_4bgl_for_caps(
        Some(wgpu::DownlevelFlags::all()),
        &default_limits,
        Some(3),
        Some(8)
    ));
    assert!(WgpuKernelExecutor::supports_scene_4bgl_for_caps(
        Some(wgpu::DownlevelFlags::all()),
        &default_limits,
        Some(4),
        Some(6)
    ));
    assert!(!WgpuKernelExecutor::supports_scene_4bgl_for_caps(
        Some(wgpu::DownlevelFlags::all()),
        &default_limits,
        Some(8),
        Some(5)
    ));
}

#[test]
fn forward_screen_shadow_binds_real_prefilter_and_uploads_sky_sh() {
    use forgeax_render_kernel_core::pso::{
        PsoKey, LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW, PASS_TAG_FORWARD_OPAQUE, VIEW_UNIFORM_BYTES,
    };

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    if !exec.supports_scene_4bgl() {
        return;
    }

    const FSS_PROBE_WGSL: &str = r#"
struct SkyShPolynomial {
  coeffs: array<vec4<f32>, 7>,
};
struct ViewSkylightScreenShadow {
  flags: vec4<f32>,
  channels: array<vec4<u32>, 4>,
};
@group(0) @binding(0) var<uniform> u_view: array<vec4<f32>, 120>;
@group(0) @binding(12) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(29) var forwardScreenSurface: texture_2d<f32>;
@group(0) @binding(34) var<uniform> skySh: SkyShPolynomial;
@group(0) @binding(35) var<uniform> u_view_skylight: ViewSkylightScreenShadow;

@group(1) @binding(0) var<uniform> u_mat: vec4<f32>;

@group(2) @binding(0) var<storage, read> s_objects: array<vec4<f32>>;
@group(2) @binding(1) var<storage, read> s_lights: array<vec4<f32>>;
@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(12) var<storage, read> s_light_modifiers: array<vec4<f32>>;
@group(2) @binding(13) var s_light_modifier: sampler;
@group(2) @binding(14) var<storage, read> s_light_tree: array<vec4<f32>>;
@group(2) @binding(32) var prefilterMap: texture_2d<f32>;

@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  let _r = s_instance_rows[0u];
  let _o = s_objects[0u].x + u_view[0u].x + u_mat.x + s_skin_joints[0u][0].x;
  return vec4<f32>(p[vid] + vec2<f32>(_o * 0.0, 0.0), 0.5, 1.0);
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
  let _l = s_lights[0u].x + s_light_modifiers[0u].x + s_light_tree[0u].x;
  let _c = textureSampleLevel(t_light_cookie, s_light_modifier, vec2<f32>(0.5, 0.5), 0u, 0.0).r;
  let _m = textureLoad(forwardScreenSurface, vec2<i32>(0, 0), 0).r;
  let pf = textureSampleLevel(prefilterMap, s_env_cube, vec2<f32>(0.5, 0.5), 0.0);
  return vec4<f32>(
    pf.r + (_l + _c + _m) * 0.0,
    skySh.coeffs[0].w,
    skySh.coeffs[6].w,
    u_view_skylight.flags.x,
  );
}
"#;

    const SHADER_ID: u32 = 9001;
    const MAT_ID: u32 = 9002;
    const OUT_TEX_ID: u32 = 9003;
    const PREFILTER_2D_ID: u32 = 9004;
    const PREFILTER_CUBE_ID: u32 = 9005;

    exec.register_shader_program(
        SHADER_ID,
        NativeShaderProgramDesc {
            code: FSS_PROBE_WGSL.to_owned(),
            vertex_entry_point: Some("vs_main".to_owned()),
            fragment_entry_point: Some("fs_main".to_owned()),
            layout_family_id: LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW as u32,
            color_formats: vec!["rgba8unorm".to_owned()],
            label: Some("test.fss-probe".to_owned()),
            ..Default::default()
        },
    )
    .expect("register fss probe shader");

    exec.create_material(
        MAT_ID,
        &NativeMaterialDesc {
            shader_program_id: SHADER_ID,
            layout_family_id: LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW as u32,
            render_state_bits: 0,
            variant_flags: 0,
            queue: 2000,
            base_color_texture_id: None,
            normal_texture_id: None,
            metallic_roughness_texture_id: None,
            emissive_texture_id: None,
            occlusion_texture_id: None,
            sampler_id: None,
            dynamic_texture_ids: Vec::new(),
            custom_bindings: Vec::new(),
            label: None,
        },
        &[0u8; 16],
    );

    exec.create_texture(
        OUT_TEX_ID,
        &NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 4,
            height: 4,
            format_code: 1, // Rgba8Unorm
            usage: 0x01 | 0x04 | 0x10,
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("test.fss-out".to_owned()),
        },
        None,
    );

    // 2D prefilter texture with distinctive R ~= 0.25 (64/255), NOT default white (255).
    let pf2d_pixels = [64u8, 128, 192, 255].repeat(4);
    exec.create_texture(
        PREFILTER_2D_ID,
        &NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 2,
            height: 2,
            format_code: 1,
            usage: 0x02 | 0x04,
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("test.fss-prefilter-2d".to_owned()),
        },
        Some(&pf2d_pixels),
    );

    // 6-layer cubemap texture with distinctive R ~= 0.50 (128/255) on face 0.
    let cube_pixels = [128u8, 32, 64, 255].repeat(4 * 6);
    exec.create_texture(
        PREFILTER_CUBE_ID,
        &NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 2,
            height: 2,
            format_code: 1,
            usage: 0x02 | 0x04,
            mip_level_count: 1,
            array_layer_count: 6,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("test.fss-prefilter-cube".to_owned()),
        },
        Some(&cube_pixels),
    );

    // Upload 80-byte skylight (flags.x = 1.0) and populate ViewUniform with env_sky_sh at float 376.
    let mut skylight_f32 = [0.0f32; 20];
    skylight_f32[0] = 1.0;
    let skylight_bytes: Vec<u8> = skylight_f32
        .iter()
        .flat_map(|v| v.to_le_bytes())
        .collect();
    exec.set_forward_screen_skylight(&skylight_bytes);

    let mut view_f32 = vec![0.0f32; (VIEW_UNIFORM_BYTES as usize) / 4];
    view_f32[376 + 3] = 0.5; // skySh.coeffs[0].w
    view_f32[376 + 27] = 1.0; // skySh.coeffs[6].w (valid flag)
    let view_bytes: Vec<u8> = view_f32.iter().flat_map(|v| v.to_le_bytes()).collect();

    let key = PsoKey::pack(
        SHADER_ID,
        0,
        1,
        PASS_TAG_FORWARD_OPAQUE,
        LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW,
        0,
        0,
    );
    let w = key.to_u32x4();

    let run_draw_with_env_slot = |exec: &mut WgpuKernelExecutor,
                                  env_slot: Option<(u32, u32)>,
                                  ticket: u32,
                                  uniforms: &[u8]|
     -> [u8; 4] {
        let mut cmds = Vec::new();
        let set_id = if let Some((slot, tex_id)) = env_slot {
            cmds.push((6u32 << 16) | (PHYS_DEF_BINDING_SET as u32));
            cmds.push(1); // set_id
            cmds.push(1); // count
            cmds.push((BINDING_KIND_TEXTURE << 16) | slot);
            cmds.push(tex_id);
            cmds.push(0);
            1u32
        } else {
            0u32
        };
        let word_len = 3 + 8;
        cmds.push(((word_len as u32) << 16) | (PHYS_BEGIN_RENDER_PASS as u32));
        cmds.push(0);
        cmds.push(1); // 1 color, 0 depth
        cmds.push(OUT_TEX_ID);
        cmds.push(0);
        cmds.push(0);
        cmds.push(0); // Clear + Store
        cmds.push(0f32.to_bits());
        cmds.push(0f32.to_bits());
        cmds.push(0f32.to_bits());
        cmds.push(0f32.to_bits());

        // BGL_SLOT_VIEW (6 words: slot, set_id, dyn_count=2, view_off=0, view_slot_mode=0)
        cmds.push((6u32 << 16) | (PHYS_SET_BIND_GROUP as u32));
        cmds.push(BGL_SLOT_VIEW);
        cmds.push(set_id);
        cmds.push(2);
        cmds.push(0);
        cmds.push(0);

        cmds.push((6u32 << 16) | (PHYS_SET_PSO as u32));
        cmds.extend_from_slice(&w);
        cmds.push(1);

        cmds.push((4u32 << 16) | (PHYS_SET_BIND_GROUP as u32));
        cmds.push(BGL_SLOT_MATERIAL);
        cmds.push(MAT_ID);
        cmds.push(0);

        cmds.push((5u32 << 16) | (PHYS_DRAW as u32));
        cmds.push(3);
        cmds.push(1);
        cmds.push(0);
        cmds.push(0);

        cmds.push((1u32 << 16) | (PHYS_END_RENDER_PASS as u32));
        cmds.push((4u32 << 16) | (PHYS_REQUEST_READBACK as u32));
        cmds.push(OUT_TEX_ID);
        cmds.push(ticket);
        cmds.push(0);

        exec.execute_physical_stream(&cmds, uniforms)
            .expect("execute fss probe stream");
        let (_, _, _, px) = exec.readback_ticket(ticket).expect("fss readback");
        [px[0], px[1], px[2], px[3]]
    };

    // Case 1: Explicit 2D prefilter + auto-synced sky_sh from ViewUniform.
    exec.set_forward_screen_prefilter(Some(PREFILTER_2D_ID));
    let px_2d = run_draw_with_env_slot(&mut exec, None, 9101, &view_bytes);
    assert!(
        (px_2d[0] as i32 - 64).abs() <= 2,
        "prefilterMap must sample real 2D prefilter (~64), got {:?}",
        px_2d
    );
    assert!(
        (px_2d[1] as i32 - 128).abs() <= 2,
        "skySh.coeffs[0].w must be auto-synced from ViewUniform (~128), got {:?}",
        px_2d
    );
    assert_eq!(px_2d[2], 255, "skySh.coeffs[6].w valid flag must be 1.0, got {:?}", px_2d);
    assert_eq!(px_2d[3], 255, "u_view_skylight.flags.x must be 1.0, got {:?}", px_2d);

    // Case 2: Clear explicit 2D prefilter and pass 6-layer cubemap in extra_bindings slot 1;
    // executor must extract a valid D2 view instead of failing validation or binding default white.
    exec.set_forward_screen_prefilter(None);
    let px_cube = run_draw_with_env_slot(&mut exec, Some((1, PREFILTER_CUBE_ID)), 9102, &view_bytes);
    assert!(
        (px_cube[0] as i32 - 128).abs() <= 2,
        "cubemap in slot 1 must bind valid D2 view (~128), got {:?}",
        px_cube
    );

    // Case 3: Combined 192-byte set_forward_screen_skylight overrides sky_sh explicitly.
    let mut combined = Vec::with_capacity(192);
    combined.extend_from_slice(&skylight_bytes);
    let mut sh_override = [0.0f32; 28];
    sh_override[3] = 0.75; // coeffs[0].w -> ~191
    sh_override[27] = 1.0; // coeffs[6].w -> 255
    for v in sh_override {
        combined.extend_from_slice(&v.to_le_bytes());
    }
    exec.set_forward_screen_skylight(&combined);
    let px_override = run_draw_with_env_slot(&mut exec, Some((6, PREFILTER_2D_ID)), 9103, &view_bytes);
    assert!((px_override[0] as i32 - 64).abs() <= 2, "slot 6 2D prefilter got {:?}", px_override);
    assert!(
        (px_override[1] as i32 - 191).abs() <= 2,
        "explicit 192-byte skylight+sky_sh must override skySh (~191), got {:?}",
        px_override
    );
}

#[test]
fn render_state_bits_decode_front_face_cw_and_cull_behavior() {
    use super::executor_pipelines::decode_render_state_front_face;
    use forgeax_render_kernel_core::planner::{
        PHYS_BEGIN_RENDER_PASS, PHYS_DRAW, PHYS_END_RENDER_PASS, PHYS_REQUEST_READBACK,
        PHYS_SET_PSO,
    };
    use forgeax_render_kernel_core::pso::{
        PsoKey, PASS_TAG_FORWARD_OPAQUE, RENDER_STATE_CULL_BACK, RENDER_STATE_FRONT_FACE_CW,
    };

    assert_eq!(
        decode_render_state_front_face(0, None),
        wgpu::FrontFace::Ccw
    );
    assert_eq!(
        decode_render_state_front_face(RENDER_STATE_FRONT_FACE_CW, None),
        wgpu::FrontFace::Cw
    );
    assert_eq!(
        decode_render_state_front_face(RENDER_STATE_FRONT_FACE_CW, Some("ccw")),
        wgpu::FrontFace::Ccw
    );
    assert_eq!(
        decode_render_state_front_face(0, Some("cw")),
        wgpu::FrontFace::Cw
    );

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };

    // Emits a single CW fullscreen triangle in clip space:
    // (-1,-1) -> (-1,3) -> (3,-1) has negative signed screen area in WebGPU Y-up NDC (CW).
    const CW_TRI_WGSL: &str = r#"
@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    var pos = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>(-1.0, 3.0),
        vec2<f32>(3.0, -1.0),
    );
    return vec4<f32>(pos[vid], 0.5, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(0.0, 1.0, 0.0, 1.0);
}
"#;
    const SHADER_ID: u32 = 889;
    const OUT_TEX_ID: u32 = 8890;

    exec.register_shader_program(
        SHADER_ID,
        NativeShaderProgramDesc {
            code: CW_TRI_WGSL.to_owned(),
            vertex_entry_point: Some("vs_main".to_owned()),
            fragment_entry_point: Some("fs_main".to_owned()),
            compute_entry_point: None,
            layout_family_id: 0,
            color_formats: vec!["rgba8unorm".to_owned()],
            sample_count: 1,
            cull_mode: None,
            front_face: None,
            primitive_topology: Some("triangle-list".to_owned()),
            label: Some("test.front-face-cw".to_owned()),
            ..Default::default()
        },
    )
    .expect("register front-face test shader");

    exec.create_texture(
        OUT_TEX_ID,
        &crate::types::NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 4,
            height: 4,
            format_code: 1,
            usage: (wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC).bits(),
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("test.front-face-out".to_owned()),
        },
        None,
    );

    let run_with_bits = |exec: &mut WgpuKernelExecutor, bits: u32, slot_id: u32, ticket: u32| -> [u8; 4] {
        let key = PsoKey::pack(SHADER_ID, 0, 1, PASS_TAG_FORWARD_OPAQUE, 0, bits, 0);
        let w = key.to_u32x4();
        let mut cmds = Vec::new();
        cmds.push((11u32 << 16) | (PHYS_BEGIN_RENDER_PASS as u32));
        cmds.push(0);
        cmds.push(1);
        cmds.push(OUT_TEX_ID);
        cmds.push(0);
        cmds.push(0);
        cmds.push(0);
        cmds.push(0f32.to_bits());
        cmds.push(0f32.to_bits());
        cmds.push(0f32.to_bits());
        cmds.push(0f32.to_bits());

        cmds.push((6u32 << 16) | (PHYS_SET_PSO as u32));
        cmds.extend_from_slice(&w);
        cmds.push(slot_id);

        cmds.push((5u32 << 16) | (PHYS_DRAW as u32));
        cmds.push(3);
        cmds.push(1);
        cmds.push(0);
        cmds.push(0);

        cmds.push((1u32 << 16) | (PHYS_END_RENDER_PASS as u32));
        cmds.push((4u32 << 16) | (PHYS_REQUEST_READBACK as u32));
        cmds.push(OUT_TEX_ID);
        cmds.push(ticket);
        cmds.push(0);

        exec.execute_physical_stream(&cmds, &[])
            .expect("execute front-face stream");
        let (_, _, _, px) = exec.readback_ticket(ticket).expect("front-face readback");
        [px[0], px[1], px[2], px[3]]
    };

    // Default frontFace = CCW with CULL_BACK culls the CW triangle -> stays black.
    let px_ccw = run_with_bits(&mut exec, RENDER_STATE_CULL_BACK, 1, 9201);
    assert_eq!(px_ccw, [0, 0, 0, 0], "CCW + CULL_BACK must cull CW triangle");

    // RENDER_STATE_FRONT_FACE_CW with CULL_BACK treats CW as front-facing -> renders green!
    let px_cw = run_with_bits(
        &mut exec,
        RENDER_STATE_CULL_BACK | RENDER_STATE_FRONT_FACE_CW,
        2,
        9202,
    );
    assert_eq!(
        px_cw,
        [0, 255, 0, 255],
        "CW + CULL_BACK must render CW triangle"
    );
}

#[test]
fn split_stream_layouts_preserve_instance_slots_and_support_bitmask() {
    use super::executor_pipelines::{
        build_split_stream_vb_layouts, split_selected_stream_layout_key, SplitStreamBinding,
        SPLIT_STREAM_MASK_TAG_BIT,
    };
    use crate::types::{NativeMeshVertexStreamDesc, NativeVertexAttribute, NativeVertexBufferLayout};

    let streams = vec![
        NativeMeshVertexStreamDesc {
            offset: 0,
            size: 36,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 0,
            }],
        },
        NativeMeshVertexStreamDesc {
            offset: 36,
            size: 36,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 1,
            }],
        },
        NativeMeshVertexStreamDesc {
            offset: 72,
            size: 24,
            array_stride: 8,
            attributes: vec![NativeVertexAttribute {
                format: "float32x2".to_owned(),
                offset: 0,
                shader_location: 2,
            }],
        },
    ];

    let inst_layout = NativeVertexBufferLayout {
        array_stride: 16,
        step_mode: Some("instance".to_owned()),
        attributes: vec![NativeVertexAttribute {
            format: "float32x4".to_owned(),
            offset: 0,
            shader_location: 4,
        }],
    };
    let vtx_layout = NativeVertexBufferLayout {
        array_stride: 32,
        step_mode: Some("vertex".to_owned()),
        attributes: vec![NativeVertexAttribute {
            format: "float32x3".to_owned(),
            offset: 0,
            shader_location: 0,
        }],
    };

    // Case 1: [vertex@0, instance@1] + all 3 streams -> instance stays at slot 1,
    // vertex streams occupy slots 0, 2, 3!
    let shader_with_inst = vec![vtx_layout.clone(), inst_layout.clone()];
    let (vbl, bindings, count) =
        build_split_stream_vb_layouts(&shader_with_inst, &streams, None)
            .expect("split layouts with instance slot");
    assert_eq!(count, 3);
    assert_eq!(vbl.len(), 4);
    assert_eq!(vbl[0].step_mode.as_deref(), Some("vertex"));
    assert_eq!(vbl[0].array_stride, 12);
    assert_eq!(vbl[1].step_mode.as_deref(), Some("instance"));
    assert_eq!(vbl[1].array_stride, 16);
    assert_eq!(vbl[2].step_mode.as_deref(), Some("vertex"));
    assert_eq!(vbl[2].array_stride, 12);
    assert_eq!(vbl[3].step_mode.as_deref(), Some("vertex"));
    assert_eq!(vbl[3].array_stride, 8);
    assert_eq!(
        &bindings[..count],
        &[
            SplitStreamBinding { gpu_slot: 0, stream_index: 0 },
            SplitStreamBinding { gpu_slot: 2, stream_index: 1 },
            SplitStreamBinding { gpu_slot: 3, stream_index: 2 },
        ]
    );

    // Case 2: Bitmask 0b101 selects streams [0, 2] skipping stream 1 (normal) while keeping instance@1.
    let (vbl_mask, b_mask, c_mask) = build_split_stream_vb_layouts(
        &shader_with_inst,
        &streams,
        Some(SPLIT_STREAM_MASK_TAG_BIT | 0b101),
    )
    .expect("bitmask split layouts with instance slot");
    assert_eq!(c_mask, 2);
    assert_eq!(vbl_mask.len(), 3);
    assert_eq!(vbl_mask[0].array_stride, 12);
    assert_eq!(vbl_mask[1].step_mode.as_deref(), Some("instance"));
    assert_eq!(vbl_mask[2].array_stride, 8);
    assert_eq!(
        &b_mask[..c_mask],
        &[
            SplitStreamBinding { gpu_slot: 0, stream_index: 0 },
            SplitStreamBinding { gpu_slot: 2, stream_index: 2 },
        ]
    );
    let key_02 = split_selected_stream_layout_key(&streams, &b_mask[..c_mask]);
    let (_, b_01, c_01) = build_split_stream_vb_layouts(&shader_with_inst, &streams, Some(2))
        .expect("prefix 2 split layouts");
    let key_01 = split_selected_stream_layout_key(&streams, &b_01[..c_01]);
    assert_ne!(key_02, key_01, "stream subsets [0,2] and [0,1] must not collide");

    // Case 3: Gap slot between vertex@0 and instance@2 stays empty (stride 0, 0 attrs).
    let shader_gap_inst = vec![vtx_layout.clone(), vtx_layout.clone(), inst_layout.clone()];
    let (vbl_gap, _, c_gap) =
        build_split_stream_vb_layouts(&shader_gap_inst, &streams, Some(1))
            .expect("gap instance layout");
    assert_eq!(c_gap, 1);
    assert_eq!(vbl_gap.len(), 3);
    assert_eq!(vbl_gap[0].array_stride, 12);
    assert_eq!(vbl_gap[1].array_stride, 0);
    assert!(vbl_gap[1].attributes.is_empty());
    assert_eq!(vbl_gap[2].step_mode.as_deref(), Some("instance"));

    // Case 4: Procedural ([]) and instance-only ([instance@0]) shaders decline split-stream override.
    assert!(build_split_stream_vb_layouts(&[], &streams, None).is_none());
    assert!(build_split_stream_vb_layouts(&[inst_layout], &streams, None).is_none());
}

#[test]
fn split_stream_gpu_instanced_bitmask_and_incompatible_fallback_fail_closed() {
    use crate::types::{NativeMeshVertexStreamDesc, NativeVertexAttribute, NativeVertexBufferLayout};
    use forgeax_render_kernel_core::planner::{
        PHYS_BEGIN_RENDER_PASS, PHYS_DRAW, PHYS_END_RENDER_PASS, PHYS_REQUEST_READBACK,
        PHYS_SET_PSO, PHYS_SET_VB,
    };
    use forgeax_render_kernel_core::pso::{PsoKey, PASS_TAG_FORWARD_OPAQUE};

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };

    // Shader reads stream 0 (@location(0) pos), stream 2 (@location(2) uv), AND instance slot 1
    // (@location(4) inst_rg), intentionally skipping stream 1 (@location(1) normal).
    const INST_MASK_WGSL: &str = r#"
struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) rgb: vec3<f32>,
};
@vertex
fn vs_main(
    @location(0) pos: vec3<f32>,
    @location(2) uv: vec2<f32>,
    @location(4) inst_rg: vec2<f32>,
) -> VsOut {
    var out: VsOut;
    out.pos = vec4<f32>(pos, 1.0);
    out.rgb = vec3<f32>(inst_rg.x, inst_rg.y, uv.x);
    return out;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return vec4<f32>(in.rgb, 1.0);
}
"#;
    const INTERLEAVED_ONLY_WGSL: &str = r#"
@vertex
fn vs_main(@location(0) pos: vec3<f32>, @location(1) col: vec3<f32>) -> @builtin(position) vec4<f32> {
    return vec4<f32>(pos + col * 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(1.0, 0.0, 0.0, 1.0);
}
"#;

    const SHADER_INST_MASK: u32 = 891;
    const SHADER_NO_SPLIT: u32 = 892;
    const MESH_SPLIT_ID: u32 = 8910;
    const INST_BUF_ID: u32 = 8911;
    const OUT_TEX_ID: u32 = 8912;

    exec.register_shader_program(
        SHADER_INST_MASK,
        NativeShaderProgramDesc {
            code: INST_MASK_WGSL.to_owned(),
            vertex_entry_point: Some("vs_main".to_owned()),
            fragment_entry_point: Some("fs_main".to_owned()),
            compute_entry_point: None,
            layout_family_id: 0,
            vertex_buffer_layouts: vec![
                NativeVertexBufferLayout {
                    array_stride: 32,
                    step_mode: Some("vertex".to_owned()),
                    attributes: vec![
                        NativeVertexAttribute {
                            format: "float32x3".to_owned(),
                            offset: 0,
                            shader_location: 0,
                        },
                        NativeVertexAttribute {
                            format: "float32x2".to_owned(),
                            offset: 24,
                            shader_location: 2,
                        },
                    ],
                },
                NativeVertexBufferLayout {
                    array_stride: 8,
                    step_mode: Some("instance".to_owned()),
                    attributes: vec![NativeVertexAttribute {
                        format: "float32x2".to_owned(),
                        offset: 0,
                        shader_location: 4,
                    }],
                },
            ],
            color_formats: vec!["rgba8unorm".to_owned()],
            sample_count: 1,
            primitive_topology: Some("triangle-list".to_owned()),
            vertex_stream_mask: Some(0b101),
            label: Some("test.split-inst-mask".to_owned()),
            ..Default::default()
        },
    )
    .expect("register instanced bitmask shader");

    exec.register_shader_program(
        SHADER_NO_SPLIT,
        NativeShaderProgramDesc {
            code: INTERLEAVED_ONLY_WGSL.to_owned(),
            vertex_entry_point: Some("vs_main".to_owned()),
            fragment_entry_point: Some("fs_main".to_owned()),
            compute_entry_point: None,
            layout_family_id: 0,
            vertex_buffer_layouts: vec![NativeVertexBufferLayout {
                array_stride: 24,
                step_mode: Some("vertex".to_owned()),
                attributes: vec![
                    NativeVertexAttribute {
                        format: "float32x3".to_owned(),
                        offset: 0,
                        shader_location: 0,
                    },
                    NativeVertexAttribute {
                        format: "float32x3".to_owned(),
                        offset: 12,
                        shader_location: 1,
                    },
                ],
            }],
            color_formats: vec!["rgba8unorm".to_owned()],
            sample_count: 1,
            primitive_topology: Some("triangle-list".to_owned()),
            label: Some("test.no-split-interleaved".to_owned()),
            ..Default::default()
        },
    )
    .expect("register interleaved-only shader");
    exec.set_shader_max_vertex_stream_count(SHADER_NO_SPLIT, Some(0));

    // Planar 3-stream split mesh:
    // stream 0: 3 positions (36 B, offset 0)
    // stream 1: 3 normals (36 B, offset 36) -- intentionally skipped by bitmask 0b101!
    // stream 2: 3 UVs (24 B, offset 72), u = 0.75 -> blue ~191
    let mesh_floats: Vec<f32> = vec![
        -1.0, -1.0, 0.0, 3.0, -1.0, 0.0, -1.0, 3.0, 0.0, // stream 0: pos
        0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, // stream 1: normal (skipped)
        0.75, 0.0, 0.75, 0.0, 0.75, 0.0, // stream 2: uv
    ];
    let mesh_bytes: Vec<u8> = mesh_floats.iter().flat_map(|f| f.to_le_bytes()).collect();
    let vb = exec.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test.split-inst-vb"),
        size: mesh_bytes.len() as u64,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    exec.queue.write_buffer(&vb, 0, &mesh_bytes);
    exec.register_mesh_buffers(MESH_SPLIT_ID, vb, None);
    exec.set_mesh_vertex_streams(
        MESH_SPLIT_ID,
        vec![
            NativeMeshVertexStreamDesc {
                offset: 0,
                size: 36,
                array_stride: 12,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x3".to_owned(),
                    offset: 0,
                    shader_location: 0,
                }],
            },
            NativeMeshVertexStreamDesc {
                offset: 36,
                size: 36,
                array_stride: 12,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x3".to_owned(),
                    offset: 0,
                    shader_location: 1,
                }],
            },
            NativeMeshVertexStreamDesc {
                offset: 72,
                size: 24,
                array_stride: 8,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x2".to_owned(),
                    offset: 0,
                    shader_location: 2,
                }],
            },
        ],
    );

    // Instance buffer at slot 1: inst_rg = (0.25, 0.5) -> R~64, G~128.
    let inst_bytes: Vec<u8> = [0.25f32, 0.5f32]
        .iter()
        .flat_map(|f| f.to_le_bytes())
        .collect();
    exec.create_buffer(
        INST_BUF_ID,
        &crate::types::NativeBufferDesc {
            size: inst_bytes.len() as u32,
            usage: (wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST).bits(),
            label: Some("test.split-inst-buf".to_owned()),
        },
        Some(&inst_bytes),
    );

    exec.create_texture(
        OUT_TEX_ID,
        &crate::types::NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 4,
            height: 4,
            format_code: 1,
            usage: (wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC).bits(),
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("test.split-inst-out".to_owned()),
        },
        None,
    );

    // Draw 1: Instanced + bitmask 0b101 split-stream draw.
    let key1 = PsoKey::pack(SHADER_INST_MASK, 1, 1, PASS_TAG_FORWARD_OPAQUE, 0, 0, 0);
    let w1 = key1.to_u32x4();
    let mut cmds1 = Vec::new();
    cmds1.push((11u32 << 16) | (PHYS_BEGIN_RENDER_PASS as u32));
    cmds1.push(0);
    cmds1.push(1);
    cmds1.push(OUT_TEX_ID);
    cmds1.push(0);
    cmds1.push(0);
    cmds1.push(0);
    cmds1.push(0f32.to_bits());
    cmds1.push(0f32.to_bits());
    cmds1.push(0f32.to_bits());
    cmds1.push(0f32.to_bits());

    cmds1.push((6u32 << 16) | (PHYS_SET_PSO as u32));
    cmds1.extend_from_slice(&w1);
    cmds1.push(1);

    cmds1.push((4u32 << 16) | (PHYS_SET_VB as u32));
    cmds1.push(0);
    cmds1.push(MESH_SPLIT_ID);
    cmds1.push(0);

    // Bind instance buffer at slot 1 (raw buffer tag 0x8000_0000 | 1).
    cmds1.push((4u32 << 16) | (PHYS_SET_VB as u32));
    cmds1.push(0x8000_0000 | 1);
    cmds1.push(INST_BUF_ID);
    cmds1.push(0);

    cmds1.push((5u32 << 16) | (PHYS_DRAW as u32));
    cmds1.push(3);
    cmds1.push(1);
    cmds1.push(0);
    cmds1.push(0);

    cmds1.push((1u32 << 16) | (PHYS_END_RENDER_PASS as u32));
    cmds1.push((4u32 << 16) | (PHYS_REQUEST_READBACK as u32));
    cmds1.push(OUT_TEX_ID);
    cmds1.push(9211);
    cmds1.push(0);

    let passes1 = exec
        .execute_physical_stream(&cmds1, &[])
        .expect("execute instanced bitmask split-stream draw");
    assert_eq!(passes1, 1);
    assert_eq!(exec.last_exec_breakdown.draw_count, 1);
    let (_, _, _, px1) = exec.readback_ticket(9211).expect("readback 9211");
    assert!(
        (px1[0] as i32 - 64).abs() <= 2
            && (px1[1] as i32 - 128).abs() <= 2
            && (px1[2] as i32 - 191).abs() <= 2
            && px1[3] == 255,
        "expected inst_rg=(64,128) + stream2 uv=(191), got {:?}",
        px1
    );

    // Draw 2: Planar 3-stream split mesh drawn against interleaved-only shader (max_vertex_stream_count=Some(0))
    // must fail closed (0 draws, 0 validation errors) and leave output at clear color.
    let key2 = PsoKey::pack(SHADER_NO_SPLIT, 1, 1, PASS_TAG_FORWARD_OPAQUE, 0, 0, 0);
    let w2 = key2.to_u32x4();
    let mut cmds2 = Vec::new();
    cmds2.push((11u32 << 16) | (PHYS_BEGIN_RENDER_PASS as u32));
    cmds2.push(0);
    cmds2.push(1);
    cmds2.push(OUT_TEX_ID);
    cmds2.push(0);
    cmds2.push(0);
    cmds2.push(0);
    cmds2.push(0f32.to_bits());
    cmds2.push(0f32.to_bits());
    cmds2.push(0f32.to_bits());
    cmds2.push(0f32.to_bits());

    cmds2.push((6u32 << 16) | (PHYS_SET_PSO as u32));
    cmds2.extend_from_slice(&w2);
    cmds2.push(2);

    cmds2.push((4u32 << 16) | (PHYS_SET_VB as u32));
    cmds2.push(0);
    cmds2.push(MESH_SPLIT_ID);
    cmds2.push(0);

    cmds2.push((5u32 << 16) | (PHYS_DRAW as u32));
    cmds2.push(3);
    cmds2.push(1);
    cmds2.push(0);
    cmds2.push(0);

    cmds2.push((1u32 << 16) | (PHYS_END_RENDER_PASS as u32));
    cmds2.push((4u32 << 16) | (PHYS_REQUEST_READBACK as u32));
    cmds2.push(OUT_TEX_ID);
    cmds2.push(9212);
    cmds2.push(0);

    let passes2 = exec
        .execute_physical_stream(&cmds2, &[])
        .expect("incompatible planar fallback must fail closed without validation error");
    assert_eq!(passes2, 1);
    assert_eq!(
        exec.last_exec_breakdown.draw_count, 0,
        "incompatible planar split mesh must skip draw"
    );
    let (_, _, _, px2) = exec.readback_ticket(9212).expect("readback 9212");
    assert_eq!(px2[0..4], [0, 0, 0, 0], "skipped draw must preserve clear color");
}

#[test]
fn wave_d_group2_shadow_arrays_ltc_and_planar_reflection_bindings_validate() {
    use crate::types::{NativeBufferDesc, NativeTextureDesc};

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    if !exec.supports_scene_4bgl() {
        return;
    }

    // Verify new capability probes return sensible values without panicking.
    assert!(exec.max_color_attachments() >= 4);
    assert!(exec.max_color_attachment_bytes_per_sample() >= 32);
    let _ = (
        exec.supports_float16_filterable(),
        exec.supports_r16float_renderable(),
        exec.supports_rg16float_renderable(),
        exec.supports_rgba16float_renderable(),
        exec.supports_rgba32float_renderable(),
    );

    // Create CSM 2d-array (4 layers), Spot 2d-array (4 layers), Point cube-array (12 layers = 2 cubes),
    // LTC 64x64 rgba16float LUTs, and Planar Reflection HDR texture + 112B uniform buffer.
    const TEX_CSM: u32 = 9401;
    const TEX_SPOT: u32 = 9402;
    const TEX_POINT: u32 = 9403;
    const TEX_LTC_LAMBERT: u32 = 9404;
    const TEX_LTC_GGX: u32 = 9405;
    const TEX_PLANAR: u32 = 9406;
    const BUF_PLANAR_UBO: u32 = 9407;
    // format codes (`types.rs::decode_format_code`): 5 = Rgba16Float, 6 = Depth32Float
    const FMT_RGBA16F: u8 = 5;
    const FMT_DEPTH32: u8 = 6;
    const USAGE_DEPTH_ARRAY: u32 = 0x04 | 0x10; // TEXTURE_BINDING | RENDER_ATTACHMENT
    const USAGE_SAMPLED: u32 = 0x04 | 0x02; // TEXTURE_BINDING | COPY_DST

    exec.create_texture(
        TEX_CSM,
        &NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 32,
            height: 32,
            format_code: FMT_DEPTH32,
            usage: USAGE_DEPTH_ARRAY,
            mip_level_count: 1,
            array_layer_count: 4,
            sample_count: 1,
            label: Some("test.csm.array".to_owned()),
            dimension: None,
            update_texture_id: None,
        },
        None,
    );
    exec.create_texture(
        TEX_SPOT,
        &NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 32,
            height: 32,
            format_code: FMT_DEPTH32,
            usage: USAGE_DEPTH_ARRAY,
            mip_level_count: 1,
            array_layer_count: 4,
            sample_count: 1,
            label: Some("test.spot.array".to_owned()),
            dimension: None,
            update_texture_id: None,
        },
        None,
    );
    exec.create_texture(
        TEX_POINT,
        &NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 16,
            height: 16,
            format_code: FMT_DEPTH32,
            usage: USAGE_DEPTH_ARRAY,
            mip_level_count: 1,
            array_layer_count: 12,
            sample_count: 1,
            label: Some("test.point.cube-array".to_owned()),
            dimension: None,
            update_texture_id: None,
        },
        None,
    );
    assert!(exec.textures.get(&TEX_CSM).unwrap().array_view.is_some());
    assert!(exec.textures.get(&TEX_SPOT).unwrap().array_view.is_some());
    if exec.supports_cube_array_depth() {
        assert!(exec.textures.get(&TEX_POINT).unwrap().cube_array_view.is_some());
    }

    let ltc_zeros = vec![0u8; 64 * 64 * 8];
    exec.create_texture(
        TEX_LTC_LAMBERT,
        &NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 64,
            height: 64,
            format_code: FMT_RGBA16F,
            usage: USAGE_SAMPLED,
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            label: Some("test.ltc.lambert".to_owned()),
            dimension: None,
            update_texture_id: None,
        },
        Some(&ltc_zeros),
    );
    exec.create_texture(
        TEX_LTC_GGX,
        &NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 64,
            height: 64,
            format_code: FMT_RGBA16F,
            usage: USAGE_SAMPLED,
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            label: Some("test.ltc.ggx".to_owned()),
            dimension: None,
            update_texture_id: None,
        },
        Some(&ltc_zeros),
    );
    exec.create_texture(
        TEX_PLANAR,
        &NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 16,
            height: 16,
            format_code: FMT_RGBA16F,
            usage: USAGE_SAMPLED | 0x10,
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            label: Some("test.planar.refl".to_owned()),
            dimension: None,
            update_texture_id: None,
        },
        None,
    );
    exec.create_buffer(
        BUF_PLANAR_UBO,
        &NativeBufferDesc {
            size: 112,
            usage: 0x40 | 0x08, // UNIFORM | COPY_DST
            label: Some("test.planar.ubo".to_owned()),
        },
        Some(&[0u8; 112]),
    );

    // Bind and unbind all three Wave D scene setters cleanly with zero wgpu validation errors.
    let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.set_scene_shadow_arrays(Some(TEX_CSM), Some(TEX_SPOT), Some(TEX_POINT));
    exec.set_scene_ltc_textures(Some(TEX_LTC_LAMBERT), Some(TEX_LTC_GGX));
    exec.set_scene_planar_reflection(Some(TEX_PLANAR), Some(BUF_PLANAR_UBO));
    exec.set_scene_shadow_map(Some(TEX_CSM));
    exec.set_scene_shadow_arrays(None, None, None);
    exec.set_scene_ltc_textures(None, None);
    exec.set_scene_planar_reflection(None, None);
    let err = pollster::block_on(scope.pop());
    assert!(err.is_none(), "Wave D Group 2 bind/unbind must produce zero validation errors: {err:?}");
}

#[test]
fn split_vertex_streams_updates_mesh_vertex_stride_for_hwrt_and_face_normals() {
    use crate::types::{NativeMeshVertexStreamDesc, NativeVertexAttribute};

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    const MESH_ID: u32 = 9201;
    const MESH_RT_EAGER_ID: u32 = 9202;

    // Planar splitVertexData (3 verts x 48 bytes = 144 bytes):
    // - Stream 0 (offset 0, stride 12): XY triangle whose exact geometric normal is +Z (0, 0, 1).
    // - Stream 1 (offset 36, stride 28): skewed floats that would produce a wrong normal at stride 48.
    // - Stream 2 (offset 120, stride 8): UVs.
    let mut planar_floats: Vec<f32> = Vec::with_capacity(3 * 12);
    planar_floats.extend_from_slice(&[
        0.0, 0.0, 0.0, // v0 pos
        1.0, 0.0, 0.0, // v1 pos
        0.0, 1.0, 0.0, // v2 pos
    ]);
    for _ in 0..3 {
        planar_floats.extend_from_slice(&[9.0, -7.0, 3.0, 1.0, 2.0, -5.0, 1.0]);
    }
    for _ in 0..3 {
        planar_floats.extend_from_slice(&[0.5, 0.25]);
    }
    assert_eq!(planar_floats.len(), 3 * 12);
    let planar_bytes: Vec<u8> = planar_floats.iter().flat_map(|f| f.to_le_bytes()).collect();
    let indices: [u16; 3] = [0, 1, 2];
    let index_bytes: Vec<u8> = indices.iter().flat_map(|i| i.to_le_bytes()).collect();
    let desc = NativeMeshDesc {
        label: Some("test.split.hwrt".to_owned()),
        vertex_count: 3,
        index_count: 3,
        is_uint32_index: false,
        topology: 0,
        vertex_layout_id: 0,
        submeshes: Vec::new(),
        vertex_streams: Vec::new(),
        ..Default::default()
    };
    let streams = vec![
        NativeMeshVertexStreamDesc {
            offset: 0,
            size: 36,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 0,
            }],
        },
        NativeMeshVertexStreamDesc {
            offset: 36,
            size: 84,
            array_stride: 28,
            attributes: vec![
                NativeVertexAttribute {
                    format: "float32x3".to_owned(),
                    offset: 0,
                    shader_location: 1,
                },
                NativeVertexAttribute {
                    format: "float32x4".to_owned(),
                    offset: 12,
                    shader_location: 3,
                },
            ],
        },
        NativeMeshVertexStreamDesc {
            offset: 120,
            size: 24,
            array_stride: 8,
            attributes: vec![NativeVertexAttribute {
                format: "float32x2".to_owned(),
                offset: 0,
                shader_location: 2,
            }],
        },
    ];

    exec.create_mesh(MESH_ID, &desc, &planar_bytes, Some(&index_bytes));
    assert_eq!(exec.meshes.get(&MESH_ID).unwrap().vertex_stride, 48);
    assert_eq!(exec.meshes.get(&MESH_ID).unwrap().raw_vertex_stride, 48);

    exec.set_mesh_vertex_streams(MESH_ID, streams.clone());
    let mesh = exec.meshes.get(&MESH_ID).unwrap();
    assert_eq!(
        mesh.vertex_stride, 12,
        "set_mesh_vertex_streams must set vertex_stride to Stream 0 position stride (12)"
    );
    assert_eq!(mesh.raw_vertex_stride, 48);
    assert!(mesh.version > 1);

    #[cfg(not(target_arch = "wasm32"))]
    {
        let normals = crate::scene_accel::compute_mesh_face_normals(
            &planar_bytes,
            mesh.vertex_count,
            mesh.vertex_stride,
            Some(&[0, 1, 2]),
            mesh.topology,
        )
        .expect("split-stream face normals");
        assert_eq!(normals.len(), 1);
        assert!(
            normals[0][0].abs() < 1e-4
                && normals[0][1].abs() < 1e-4
                && (normals[0][2] - 1.0).abs() < 1e-4,
            "expected [0, 0, 1] from Stream 0 stride 12, got {:?}",
            normals[0]
        );
    }

    // Even when scene_accel was already active at create_mesh time, attaching split streams must
    // invalidate any stale stride-48 face normals and re-hydrate accurately at stride 12.
    exec.scene_accel_ever_used = true;
    exec.create_mesh(MESH_RT_EAGER_ID, &desc, &planar_bytes, Some(&index_bytes));
    exec.set_mesh_vertex_streams(MESH_RT_EAGER_ID, streams);
    #[cfg(not(target_arch = "wasm32"))]
    {
        let eager_mesh = exec.meshes.get(&MESH_RT_EAGER_ID).unwrap();
        assert_eq!(eager_mesh.vertex_stride, 12);
        assert!(
            eager_mesh.rt_triangles.is_none(),
            "set_mesh_vertex_streams must invalidate stale pre-split rt_triangles"
        );
        if exec.ray_query_supported() {
            let empty_scene = RetainedRenderScene::new();
            exec.ensure_rt_mesh_tables(&empty_scene, &[MESH_RT_EAGER_ID], true, false);
            let hydrated = exec
                .meshes
                .get(&MESH_RT_EAGER_ID)
                .unwrap()
                .rt_triangles
                .as_ref()
                .expect("re-hydrated split-stream triangles");
            let expected_z_oct = crate::scene_accel::pack_oct_snorm2x16([0.0, 0.0, 1.0]);
            assert_eq!(
                hydrated[0][9], expected_z_oct,
                "hydrated face normal oct16={:#x}, expected {:#x}",
                hydrated[0][9], expected_z_oct
            );
        }
    }

    // Clearing split streams must restore raw_vertex_stride (48).
    exec.set_mesh_vertex_streams(MESH_ID, Vec::new());
    assert_eq!(exec.meshes.get(&MESH_ID).unwrap().vertex_stride, 48);
}

#[test]
fn destroying_or_replacing_bound_scene_resources_clears_scene_4bgl_state_to_fallback() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    if !exec.supports_scene_4bgl() {
        return;
    }

    const TEX_CSM: u32 = 9301;
    const TEX_SPOT: u32 = 9302;
    const TEX_POINT: u32 = 9303;
    const TEX_LTC_LAMBERT: u32 = 9304;
    const TEX_LTC_GGX: u32 = 9305;
    const TEX_PLANAR: u32 = 9306;
    const BUF_PLANAR_UBO: u32 = 9307;
    const TEX_PROBE_PMREM: u32 = 9308;
    const BUF_PROBE_TABLE: u32 = 9309;

    const FMT_RGBA16F: u8 = 5;
    const FMT_DEPTH32: u8 = 6;
    const USAGE_DEPTH_ARRAY: u32 = 0x04 | 0x10;
    const USAGE_SAMPLED: u32 = 0x04 | 0x02;

    let mk_depth = |layers: u32, label: &str| NativeTextureDesc {
        prefilter_env_cubemap: false,
        prefilter_blur_sigma: 0.0,
        width: 16,
        height: 16,
        format_code: FMT_DEPTH32,
        usage: USAGE_DEPTH_ARRAY,
        mip_level_count: 1,
        array_layer_count: layers,
        sample_count: 1,
        label: Some(label.to_owned()),
        dimension: None,
        update_texture_id: None,
    };
    let mk_rgba16f = |layers: u32, label: &str| NativeTextureDesc {
        prefilter_env_cubemap: false,
        prefilter_blur_sigma: 0.0,
        width: 8,
        height: 8,
        format_code: FMT_RGBA16F,
        usage: USAGE_SAMPLED | 0x10,
        mip_level_count: 1,
        array_layer_count: layers,
        sample_count: 1,
        label: Some(label.to_owned()),
        dimension: None,
        update_texture_id: None,
    };

    exec.create_texture(TEX_CSM, &mk_depth(4, "test.destroy.csm"), None);
    exec.create_texture(TEX_SPOT, &mk_depth(4, "test.destroy.spot"), None);
    exec.create_texture(TEX_POINT, &mk_depth(12, "test.destroy.point"), None);
    exec.create_texture(TEX_LTC_LAMBERT, &mk_rgba16f(1, "test.destroy.ltc-l"), None);
    exec.create_texture(TEX_LTC_GGX, &mk_rgba16f(1, "test.destroy.ltc-g"), None);
    exec.create_texture(TEX_PLANAR, &mk_rgba16f(1, "test.destroy.planar"), None);
    exec.create_texture(TEX_PROBE_PMREM, &mk_rgba16f(2, "test.destroy.probe"), None);
    exec.create_buffer(
        BUF_PLANAR_UBO,
        &NativeBufferDesc {
            size: 112,
            usage: 0x40 | 0x08,
            label: Some("test.destroy.planar-ubo".to_owned()),
        },
        Some(&[0u8; 112]),
    );
    exec.create_buffer(
        BUF_PROBE_TABLE,
        &NativeBufferDesc {
            size: 800,
            usage: 0x40 | 0x08,
            label: Some("test.destroy.probe-ubo".to_owned()),
        },
        Some(&[0u8; 800]),
    );

    exec.set_scene_shadow_arrays(Some(TEX_CSM), Some(TEX_SPOT), Some(TEX_POINT));
    exec.set_scene_ltc_textures(Some(TEX_LTC_LAMBERT), Some(TEX_LTC_GGX));
    exec.set_scene_planar_reflection(Some(TEX_PLANAR), Some(BUF_PLANAR_UBO));
    exec.set_scene_reflection_probes(Some(TEX_PROBE_PMREM), Some(BUF_PROBE_TABLE));

    let expected_point = if exec.supports_cube_array_depth() {
        Some(TEX_POINT)
    } else {
        None
    };
    assert_eq!(
        exec.scene_4bgl.as_ref().unwrap().bound_scene_resource_ids(),
        [
            Some(TEX_CSM),
            Some(TEX_SPOT),
            expected_point,
            Some(TEX_LTC_LAMBERT),
            Some(TEX_LTC_GGX),
            Some(TEX_PLANAR),
            Some(BUF_PLANAR_UBO),
            Some(TEX_PROBE_PMREM),
            Some(BUF_PROBE_TABLE),
        ]
    );

    // Destroy bound textures/buffers and replace two texture IDs in-place via create_texture.
    exec.destroy_texture(TEX_PLANAR);
    exec.destroy_buffer(BUF_PLANAR_UBO);
    exec.destroy_texture(TEX_CSM);
    exec.destroy_texture(TEX_SPOT);
    exec.destroy_texture(TEX_POINT);
    exec.destroy_texture(TEX_LTC_LAMBERT);
    exec.destroy_buffer(BUF_PROBE_TABLE);
    exec.create_texture(TEX_LTC_GGX, &mk_rgba16f(1, "test.replaced.ltc-g"), None);
    exec.create_texture(TEX_PROBE_PMREM, &mk_rgba16f(2, "test.replaced.probe"), None);

    assert_eq!(
        exec.scene_4bgl.as_ref().unwrap().bound_scene_resource_ids(),
        [None; 9],
        "destroying or replacing bound scene resources must immediately clear Scene4BglState slots to None"
    );

    // Submit a real GPU draw referencing `s4.mesh_scene_bind_group` to prove wgpu validates zero
    // destroyed textures/buffers are retained in the rebuilt bind group.
    let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let s4 = exec.scene_4bgl.as_ref().unwrap();
    let shader = exec
        .device
        .create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("test.destroy-fallback-draw"),
            source: wgpu::ShaderSource::Wgsl(
                r#"
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
    return vec4<f32>(p[i], 0.0, 1.0);
}
@fragment fn fs() -> @location(0) vec4<f32> {
    return vec4<f32>(0.2, 0.4, 0.6, 1.0);
}
"#
                .into(),
            ),
        });
    let pso = exec
        .device
        .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("test.destroy-fallback-pso"),
            layout: Some(&s4.pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[],
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });
    let out_tex = exec.device.create_texture(&wgpu::TextureDescriptor {
        label: Some("test.destroy-fallback-out"),
        size: wgpu::Extent3d {
            width: 2,
            height: 2,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
    });
    let out_view = out_tex.create_view(&wgpu::TextureViewDescriptor::default());
    let mat_ubo = exec.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test.destroy-fallback-mat"),
        size: 64,
        usage: wgpu::BufferUsages::UNIFORM,
        mapped_at_creation: false,
    });
    let mat_bg = s4.create_material_bind_group(&exec.device, &mat_ubo, None, None, None, None, None, None);
    let mut enc = exec
        .device
        .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
    {
        let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("test.destroy-fallback-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &out_view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        pass.set_pipeline(&pso);
        pass.set_bind_group(0, &s4.view_bind_group, &[0]);
        pass.set_bind_group(1, &mat_bg, &[]);
        pass.set_bind_group(2, &s4.mesh_scene_bind_group, &[]);
        pass.set_bind_group(3, &s4.instances_bind_group, &[]);
        pass.draw(0..3, 0..1);
    }
    exec.queue.submit(std::iter::once(enc.finish()));
    let _ = exec.device.poll(wgpu::PollType::wait_indefinitely());
    let err = pollster::block_on(scope.pop());
    assert!(
        err.is_none(),
        "submitting Scene4BglState::mesh_scene_bind_group after destroying bound resources must produce zero validation errors: {err:?}"
    );
}

#[test]
fn decode_binding_subresource_view_guards_cube_array_when_unsupported() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    const TEX_CUBE6: u32 = 9401;
    const TEX_CUBE12: u32 = 9402;
    const PACKED_CUBE_ARRAY: u32 = (1u32 << 31) | (3u32 << 28);

    for (id, layers) in [(TEX_CUBE6, 6u32), (TEX_CUBE12, 12u32)] {
        exec.create_texture(
            id,
            &NativeTextureDesc {
                prefilter_env_cubemap: false,
                prefilter_blur_sigma: 0.0,
                width: 8,
                height: 8,
                format_code: 6, // Depth32Float
                usage: 0x04 | 0x10,
                mip_level_count: 1,
                array_layer_count: layers,
                sample_count: 1,
                label: Some(format!("test.cube-guard.{layers}")),
                dimension: None,
                update_texture_id: None,
            },
            None,
        );
    }

    let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let t6 = exec.textures.get(&TEX_CUBE6).unwrap();
    let t12 = exec.textures.get(&TEX_CUBE12).unwrap();
    assert!(decode_binding_subresource_view(t6, PACKED_CUBE_ARRAY, false).is_some());
    assert!(decode_binding_subresource_view(t12, PACKED_CUBE_ARRAY, false).is_some());
    if exec.supports_cube_array_depth() {
        assert!(decode_binding_subresource_view(t6, PACKED_CUBE_ARRAY, true).is_some());
        assert!(decode_binding_subresource_view(t12, PACKED_CUBE_ARRAY, true).is_some());
    }
    let err = pollster::block_on(scope.pop());
    assert!(
        err.is_none(),
        "CubeArray fallback views must produce zero wgpu validation errors: {err:?}"
    );
}

#[test]
fn deferred_visible_surface_occlusion_rows_bind_group_validates_across_sources_and_growth() {
    use forgeax_render_kernel_core::planner::{
        cmd_header, PHYS_BEGIN_RENDER_PASS, PHYS_DRAW, PHYS_DRAW_OCCLUDED, PHYS_END_RENDER_PASS,
        PHYS_REQUEST_READBACK, PHYS_SET_BIND_GROUP, PHYS_SET_IB, PHYS_SET_PSO,
        PHYS_SET_ROWS_SOURCE, PHYS_SET_VB,
    };
    use forgeax_render_kernel_core::pso::{
        PsoKey, BGL_SLOT_MATERIAL, LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE, PASS_TAG_FORWARD_OPAQUE,
    };

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    if exec.scene_4bgl.is_none() {
        return;
    }

    const OUT_TEX_ID: u32 = 9501;
    const SHADER_ID: u32 = 9502;
    const MAT_ID: u32 = 9503;
    const MESH_ID: u32 = 9504;

    exec.create_texture(
        OUT_TEX_ID,
        &NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width: 2,
            height: 2,
            format_code: 1, // Rgba8Unorm
            usage: 0x01 | 0x04 | 0x10,
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            label: Some("test.vis-surf-occ.out".to_owned()),
            dimension: None,
            update_texture_id: None,
        },
        None,
    );

    const VIS_SURF_WGSL: &str = r#"
struct TemporalView {
    prev_view_proj: mat4x4<f32>,
    curr_view_proj: mat4x4<f32>,
    params0: vec4<f32>,
};
@group(3) @binding(0) var<storage, read> s_rows: array<u32>;
@group(3) @binding(1) var<storage, read> s_prev_obj: array<vec4<f32>>;
@group(3) @binding(2) var<uniform> u_temporal_view: TemporalView;
@group(3) @binding(7) var<storage, read> s_vis_rows: array<u32>;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) tag: f32,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
    let r = f32(s_rows[0] & 1u) * 0.0 + f32(s_vis_rows[0] & 1u) * 0.0
          + s_prev_obj[0].x * 0.0 + u_temporal_view.params0.x * 0.0;
    var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
    var out: VsOut;
    out.pos = vec4<f32>(p[vid % 3u], 0.5, 1.0);
    out.tag = 1.0 + r;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return vec4<f32>(0.25 * in.tag, 0.75, 0.5, 1.0);
}
"#;

    exec.register_shader_program(
        SHADER_ID,
        NativeShaderProgramDesc {
            code: VIS_SURF_WGSL.to_owned(),
            vertex_entry_point: Some("vs_main".to_owned()),
            fragment_entry_point: Some("fs_main".to_owned()),
            compute_entry_point: None,
            layout_family_id: LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE as u32,
            custom_material_layout: None,
            bind_group_layouts: None,
            vertex_buffer_layouts: Vec::new(),
            color_formats: vec!["rgba8unorm".to_owned()],
            no_color_targets: false,
            color_targets: Vec::new(),
            depth_format: None,
            depth_stencil: None,
            sample_count: 1,
            alpha_to_coverage: None,
            blend_mode: None,
            blend_state: None,
            cull_mode: None,
            front_face: None,
            primitive_topology: Some("triangle-list".to_owned()),
            vertex_stream_mask: None,
            max_vertex_stream_count: None,
            label: Some("test.vis-surf-occ.shader".to_owned()),
        },
    )
    .expect("register DeferredVisibleSurface shader");

    exec.create_material(
        MAT_ID,
        &NativeMaterialDesc {
            shader_program_id: SHADER_ID,
            layout_family_id: LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE as u32,
            render_state_bits: 0,
            variant_flags: 0,
            queue: 1000,
            base_color_texture_id: None,
            normal_texture_id: None,
            metallic_roughness_texture_id: None,
            emissive_texture_id: None,
            occlusion_texture_id: None,
            sampler_id: None,
            dynamic_texture_ids: Vec::new(),
            custom_bindings: Vec::new(),
            label: Some("test.vis-surf-occ.mat".to_owned()),
        },
        &[0u8; 64],
    );

    let verts = [0u8; 48 * 3]; // layout_id 0 = 48-byte standard vertex
    let indices: [u16; 3] = [0, 1, 2];
    let ibytes: Vec<u8> = indices.iter().flat_map(|i| i.to_le_bytes()).collect();
    exec.create_mesh(
        MESH_ID,
        &NativeMeshDesc {
            vertex_layout_id: 0,
            vertex_count: 3,
            index_count: 3,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            label: Some("test.vis-surf-occ.mesh".to_owned()),
            ..Default::default()
        },
        &verts,
        Some(&ibytes),
    );

    let occ_draws = forgeax_render_kernel_core::draw_list::OcclusionDraws {
        args: vec![3, 1, 0, 0, 0, 0, 0, 0, 0, 0],
        slot_draw: vec![0; 4],
    };
    exec.set_scene_occlusion_draws_enabled(true);
    exec.upload_visible_surface_data(&[0u32; 4], &[0u8; 112], &[0u8; 144]);
    exec.set_occlusion_plan([0, 4], &occ_draws);

    let pso_key = PsoKey::pack(
        SHADER_ID,
        0,
        0,
        PASS_TAG_FORWARD_OPAQUE,
        LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
        0,
        0,
    );
    let [w0, w1, w2, w3] = [
        pso_key.lo as u32,
        (pso_key.lo >> 32) as u32,
        pso_key.hi as u32,
        (pso_key.hi >> 32) as u32,
    ];

    let build_stream = |ticket: u32| -> Vec<u32> {
        let mut s = Vec::new();
        s.push(cmd_header(PHYS_BEGIN_RENDER_PASS, 11));
        s.push(0);
        s.push(1); // 1 color, 0 depth
        s.push(OUT_TEX_ID);
        s.push(0);
        s.push(0);
        s.push(0); // Clear + Store
        s.push(0f32.to_bits());
        s.push(0f32.to_bits());
        s.push(0f32.to_bits());
        s.push(1f32.to_bits());

        s.push(cmd_header(PHYS_SET_PSO, 6));
        s.extend_from_slice(&[w0, w1, w2, w3, 1]);
        s.push(cmd_header(PHYS_SET_BIND_GROUP, 3));
        s.extend_from_slice(&[BGL_SLOT_MATERIAL as u32, MAT_ID]);
        s.push(cmd_header(PHYS_SET_VB, 4));
        s.extend_from_slice(&[0, MESH_ID, 0]);
        s.push(cmd_header(PHYS_SET_IB, 4));
        s.extend_from_slice(&[MESH_ID, 0, 0]);

        // Source 1 (visible rows) -> occluded draw (phase 0)
        s.push(cmd_header(PHYS_SET_ROWS_SOURCE, 2));
        s.push(1);
        s.push(cmd_header(PHYS_DRAW_OCCLUDED, 3));
        s.extend_from_slice(&[0, 0]);

        // Source 2 (retest rows) -> occluded draw (phase 1)
        s.push(cmd_header(PHYS_SET_ROWS_SOURCE, 2));
        s.push(2);
        s.push(cmd_header(PHYS_DRAW_OCCLUDED, 3));
        s.extend_from_slice(&[0, 1]);

        // Source 0 (direct instance rows) -> direct draw
        s.push(cmd_header(PHYS_SET_ROWS_SOURCE, 2));
        s.push(0);
        s.push(cmd_header(PHYS_DRAW, 5));
        s.extend_from_slice(&[3, 1, 0, 0]);

        s.push(cmd_header(PHYS_END_RENDER_PASS, 1));
        s.push(cmd_header(PHYS_REQUEST_READBACK, 4));
        s.extend_from_slice(&[OUT_TEX_ID, ticket, 0]);
        s
    };

    let scope1 = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.execute_physical_stream(&build_stream(951), &[])
        .expect("frame 1 execute");
    let err1 = pollster::block_on(scope1.pop());
    assert!(
        err1.is_none(),
        "DeferredVisibleSurface + PHYS_SET_ROWS_SOURCE(1/2/0) must produce zero validation errors: {err1:?}"
    );
    let (_w, _h, _fmt, rgba1) = exec.readback_ticket(951).expect("readback 951");
    assert_eq!((rgba1[0], rgba1[1], rgba1[3]), (64, 191, 255));
    assert!((rgba1[2] as i16 - 128).abs() <= 1, "expected B ~ 128, got {:?}", &rgba1[0..4]);

    // Grow both occlusion visible_rows (> 1024) and visible_surface buffers to verify BG invalidation.
    exec.upload_visible_surface_data(&vec![0u32; 512], &vec![0u8; 4096], &[0u8; 144]);
    exec.set_occlusion_plan([0, 2048], &occ_draws);

    let scope2 = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.execute_physical_stream(&build_stream(952), &[])
        .expect("frame 2 execute after buffer growth");
    let err2 = pollster::block_on(scope2.pop());
    assert!(
        err2.is_none(),
        "DeferredVisibleSurface occlusion rows BG must rebuild cleanly after buffer reallocation: {err2:?}"
    );
    let (_w, _h, _fmt, rgba2) = exec.readback_ticket(952).expect("readback 952");
    assert_eq!((rgba2[0], rgba2[1], rgba2[3]), (64, 191, 255));
    assert!((rgba2[2] as i16 - 128).abs() <= 1, "expected B ~ 128, got {:?}", &rgba2[0..4]);
}

#[test]
fn translated_world_f64_shifts_objects_without_f32_cancellation() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    // 100,000,000.125 cannot be represented in f32 (ULP at 1e8 is 8.0), so f64 subtraction
    // must happen on CPU before casting to f32.
    exec.set_pre_view_translation(-100_000_000.0, 25_000_000.0, -5_000_000.0);
    assert_eq!(
        exec.pre_view_translation(),
        [-100_000_000.0, 25_000_000.0, -5_000_000.0]
    );
    exec.set_object_world_origin_f64(42, 100_000_000.125, -24_999_998.5, 5_000_000.75);

    let mut scene = forgeax_render_kernel_core::scene::RetainedRenderScene::new();
    scene.object_ids.push(42);
    scene.transforms.push([
        1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1e8, -2.5e7, 5e6, 1.0,
    ]);
    scene.draw_params.push([0.0; 8]);
    scene.skin_slots.push(0);
    scene.object_to_row.insert(42, 0);

    let Some(ref mut s4) = exec.scene_4bgl else {
        return;
    };
    let mut staging = crate::staging_ring::FrameUploadStaging::new();
    let stats = s4.sync_scene_and_instances(&exec.device, &exec.queue, &mut staging, None, &mut scene, &[0]);
    assert_eq!(stats.dirty_rows_uploaded, 1);
    exec.remove_object_world_origin_f64(42);
}

#[path = "executor_mobile_pso_tests.rs"]
mod mobile_pso_tests;

#[test]
fn exec_breakdown_separates_hal_encode_submit_present_and_tracks_gpu_in_flight() {
    use crate::types::{NativeTextureDesc, NativeThreadStats};

    // 1. Verify NativeThreadStats carries the 3 new non-overlapping buckets + gpu_in_flight_count
    //    alongside existing breakdown fields.
    let stats = NativeThreadStats {
        last_encode_us: 100.0,
        last_vello_ui_us: 50.0,
        last_acquire_us: 25.0,
        last_hal_encode_us: 400.0,
        last_submit_us: 150.0,
        last_present_us: 75.0,
        last_gpu_wait_us: 10.0,
        gpu_in_flight_count: 2,
        ..Default::default()
    };
    assert_eq!(stats.last_acquire_us, 25.0);
    assert_eq!(stats.last_hal_encode_us, 400.0);
    assert_eq!(stats.last_present_us, 75.0);
    assert_eq!(stats.gpu_in_flight_count, 2);

    // 2. Execute a real headless pass and verify breakdown + 2-frame-in-flight depth cap.
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let tex_id = 9_901u32;
    exec.create_texture(
        tex_id,
        &NativeTextureDesc {
            width: 32,
            height: 32,
            format_code: 2, // Rgba8Unorm
            usage: 0x10 | 0x01, // RENDER_ATTACHMENT | COPY_SRC
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            ..Default::default()
        },
        None,
    );

    let mut stream = Vec::new();
    push_phys_render_pass(&mut stream, &[tex_id], None);

    // Run 3 frames: headless has no swapchain (acquire_ns == 0, present_ns == 0),
    // hal_encode_ns + submit_ns are populated, and gpu_in_flight_count caps at 2.
    for _ in 0..3 {
        let passes = exec
            .execute_physical_stream(&stream, &[])
            .expect("execute headless pass");
        assert_eq!(passes, 1);
    }
    let br = exec.last_exec_breakdown();
    assert_eq!(br.pass_count, 1);
    assert_eq!(br.acquire_ns, 0);
    assert_eq!(br.present_ns, 0);
    assert!(br.hal_encode_ns > 0 || br.submit_ns > 0);
    assert!(
        br.gpu_in_flight_count >= 1 && br.gpu_in_flight_count <= 2,
        "expected gpu_in_flight_count in 1..=2, got {}",
        br.gpu_in_flight_count
    );

    // 3. Verify late-acquire still rejects swapchain-targeting streams when no surface is attached.
    let mut swap_stream = Vec::new();
    push_phys_render_pass(&mut swap_stream, &[SURFACE_SWAPCHAIN_HANDLE], None);
    let err = exec.execute_physical_stream(&swap_stream, &[]);
    assert!(
        err.is_err(),
        "swapchain stream without attached surface must return SurfaceError"
    );
}
