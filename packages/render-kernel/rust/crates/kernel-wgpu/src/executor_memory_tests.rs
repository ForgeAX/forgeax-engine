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
        },
        vbytes,
        Some(ibytes),
    );

    // create_mesh must NOT eagerly allocate HWRT CPU triangle/normal tables before RT is used.
    #[cfg(not(target_arch = "wasm32"))]
    {
        let m = exec.meshes.get(&1).unwrap();
        assert!(
            m.rt_indices.is_none() && m.rt_face_normals.is_none(),
            "create_mesh must stay lazy for HWRT CPU tables until scene_accel is actually used"
        );
        if exec.ray_query_supported() {
            // Lazy GPU readback hydration must reconstruct exact face normal [0, 0, 1] on demand.
            exec.ensure_rt_mesh_tables(&[1]);
            let m = exec.meshes.get(&1).unwrap();
            let normals = m.rt_face_normals.as_ref().expect("hydrated face normals");
            assert_eq!(normals.len(), 1);
            assert!((normals[0][2] - 1.0).abs() < 1e-4, "normal={:?}", normals[0]);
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
            m.rt_indices.is_none() && m.rt_face_normals.is_none(),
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
            label: Some("test.shadow-depth".to_owned()),
        },
        None,
    );

    let sample_depth_lit = |exec: &WgpuKernelExecutor| -> u8 {
        let depth_view = &exec.textures.get(&DEPTH_TEX_ID).unwrap().view;
        let cmp_sampler = exec.device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("test.shadow-cmp"),
            compare: Some(wgpu::CompareFunction::LessEqual),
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
        "fresh Depth32Float attachment must initialize to 1.0 (unshadowed), not 0.0"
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
            label: Some("test.mipgen-red".to_owned()),
        },
        Some(&red_4x4),
    );

    let mut mixed_stream = Vec::new();
    // Persistent depth pass clearing shadow texture to 0.25 (< 0.5 -> shadowed).
    push_phys_render_pass(&mut mixed_stream, &[], Some((DEPTH_TEX_ID, 0.25)));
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

    // Verify persistent depth pass actually ran (depth=0.25 -> LessEqual(0.5, 0.25) = 0).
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

    let mut pso_table = PsoTable::default();
    // Simulate frame 0 observing forward opaque pass and only compiling the in-frustum shader (10).
    let fmts = vec![wgpu::TextureFormat::Rgba8Unorm];
    exec.observed_opaque_pass = Some((2, 1, fmts.clone()));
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
        !exec.has_compiled_render_pipeline(off_w, u32::MAX, 1, &fmts),
        "off-frustum shader must start uncompiled before Flush prewarm"
    );

    let compiled = exec.prewarm_uncompiled_scene_psos(&scene, &mut pso_table);
    assert_eq!(compiled, 1, "expected exactly the 1 off-frustum PSO to compile");
    let off_pso = pso_table.get_or_admit(off_key, PsoStatus::Ready);
    assert!(
        exec.has_compiled_render_pipeline(off_w, off_pso.slot_id, 1, &fmts),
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
    exec.ensure_render_pipeline(w16[0], w16[1], w16[2], w16[3], pso16.slot_id, 1, &fmts);
    assert!(
        exec.has_compiled_render_pipeline(w16, pso16.slot_id, 1, &fmts),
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
    exec.observed_opaque_pass = Some((2, 1, fmts.clone()));

    let prewarmed = exec.prewarm_uncompiled_scene_psos(&scene, &mut pso_table);
    assert_eq!(
        prewarmed, 1,
        "prewarm must compile off-frustum shader with generation >= 16"
    );

    // Destroying the gen >= 16 shader must evict its compiled PSO cleanly.
    exec.destroy_shader_program(shader_gen16);
    assert!(
        !exec.has_compiled_render_pipeline(w16, pso16.slot_id, 1, &fmts),
        "destroy_shader_program must evict PSOs keyed by low-24 shader_id"
    );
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
            label: Some("test.replace-tex.old".to_owned()),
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
            label: Some("test.replace-tex.new".to_owned()),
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
        color_formats: vec![wgpu::TextureFormat::Rgba8Unorm],
        last_used_frame: std::sync::Arc::new(std::sync::atomic::AtomicU64::new(frame)),
    };

    let key_301 = [0, 301u32 << 8, 0, 0];
    let key_302 = [0, 302u32 << 8, 0, 0];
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
