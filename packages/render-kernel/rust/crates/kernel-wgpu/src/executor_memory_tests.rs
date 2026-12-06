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
