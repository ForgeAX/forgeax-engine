use super::*;

#[test]
fn astc_6x6_non_multiple_of_block_size_preserves_exact_logical_extent_and_zero_uv_shift() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    if !exec
        .device
        .features()
        .contains(wgpu::Features::TEXTURE_COMPRESSION_ASTC)
    {
        return;
    }
    // Khronos ASTC 2D void-extent constant-color 16-byte blocks (RGBA16 UNORM).
    const ASTC_RED: [u8; 16] = [
        0xFC, 0xFD, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00, 0xFF,
        0xFF,
    ];
    const ASTC_GREEN: [u8; 16] = [
        0xFC, 0xFD, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00, 0x00, 0xFF, 0xFF, 0x00, 0x00, 0xFF,
        0xFF,
    ];
    const ASTC_BLUE: [u8; 16] = [
        0xFC, 0xFD, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xFF, 0xFF,
        0xFF,
    ];

    // 512x512 (not divisible by 6: 86x86 blocks, physical 516x516) with full 10-mip chain.
    // On mip 0, columns bx=0..84 (x=0..509) are RED and column bx=85 (x=510..511 + padding 512..515) is GREEN.
    // On mips 1..9, all blocks are BLUE.
    let w: u32 = 512;
    let h: u32 = 512;
    let mips: u32 = 10;
    let mut payload = Vec::new();
    for mip in 0..mips {
        let mw = (w >> mip).max(1);
        let mh = (h >> mip).max(1);
        let bx = mw.div_ceil(6);
        let by = mh.div_ceil(6);
        for _y in 0..by {
            for x in 0..bx {
                if mip == 0 {
                    payload.extend_from_slice(if x == bx - 1 { &ASTC_GREEN } else { &ASTC_RED });
                } else {
                    payload.extend_from_slice(&ASTC_BLUE);
                }
            }
        }
    }

    let desc = NativeTextureDesc {
        prefilter_env_cubemap: false,
        prefilter_blur_sigma: 0.0,
        width: w,
        height: h,
        format_code: 37, // TEXTURE_FORMAT_ASTC_6X6_UNORM
        mip_level_count: mips,
        sample_count: 1,
        usage: wgpu::TextureUsages::TEXTURE_BINDING.bits(),
        array_layer_count: 1,
        dimension: None,
        label: Some("test.astc6x6.512".to_owned()),
        update_texture_id: None,
    };
    exec.create_texture(901, &desc, Some(&payload));

    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "android",
        target_os = "linux"
    ))]
    {
        let entry = exec.textures.get(&901).expect("ASTC 6x6 texture created");
        assert_eq!(entry.width, 512, "must retain exact logical width 512");
        assert_eq!(entry.height, 512, "must retain exact logical height 512");
        assert_eq!(
            entry.texture.size(),
            wgpu::Extent3d {
                width: 512,
                height: 512,
                depth_or_array_layers: 1,
            },
            "GPU texture must use exact logical 512x512 extent instead of rounded 516x516"
        );
        assert!(
            exec.update_texture_in_place(901, &desc, Some(&payload)),
            "update_texture_in_place must reuse exact-extent ASTC 6x6 texture"
        );
    }

    // Sample 4 discriminator pixels on real GPU:
    //   px 0: u = 508.5/512.0 (lod 0) -> RED on 512x512 (would wrongly hit GREEN at x=512.5 on 516x516!)
    //   px 1: u = 510.5/512.0 (lod 0) -> GREEN on 512x512
    //   px 2: u = 1.0 + 1.5/512.0 (Repeat, lod 0) -> wraps cleanly to RED texel 1
    //   px 3: u = 0.5 (lod 1) -> BLUE from mip 1
    let wgsl = r#"
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;

@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
    var pos = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>(3.0, -1.0),
        vec2<f32>(-1.0, 3.0),
    );
    return vec4<f32>(pos[vi], 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) frag: vec4<f32>) -> @location(0) vec4<f32> {
    let idx = u32(frag.x);
    if (idx == 0u) {
        return textureSampleLevel(t_src, s_src, vec2<f32>(508.5 / 512.0, 0.5), 0.0);
    } else if (idx == 1u) {
        return textureSampleLevel(t_src, s_src, vec2<f32>(510.5 / 512.0, 0.5), 0.0);
    } else if (idx == 2u) {
        return textureSampleLevel(t_src, s_src, vec2<f32>(1.0 + 1.5 / 512.0, 0.5), 0.0);
    }
    return textureSampleLevel(t_src, s_src, vec2<f32>(0.5, 0.5), 1.0);
}
"#;
    let shader = exec
        .device
        .create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("test.astc6x6-probe"),
            source: wgpu::ShaderSource::Wgsl(wgsl.into()),
        });
    let sampler = exec.device.create_sampler(&wgpu::SamplerDescriptor {
        label: Some("test.astc6x6-repeat-nearest"),
        address_mode_u: wgpu::AddressMode::Repeat,
        address_mode_v: wgpu::AddressMode::Repeat,
        mag_filter: wgpu::FilterMode::Nearest,
        min_filter: wgpu::FilterMode::Nearest,
        mipmap_filter: wgpu::MipmapFilterMode::Nearest,
        ..Default::default()
    });
    let pso = exec
        .device
        .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("test.astc6x6-probe-pso"),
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
        });
    let tex_view = &exec.textures.get(&901).unwrap().view;
    let bg = exec.device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("test.astc6x6-probe-bg"),
        layout: &pso.get_bind_group_layout(0),
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(tex_view),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::Sampler(&sampler),
            },
        ],
    });
    let out_tex = exec.device.create_texture(&wgpu::TextureDescriptor {
        label: Some("test.astc6x6-probe-out"),
        size: wgpu::Extent3d {
            width: 4,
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
        label: Some("test.astc6x6-probe-readback"),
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
            width: 4,
            height: 1,
            depth_or_array_layers: 1,
        },
    );
    exec.queue.submit([enc.finish()]);
    let slice = staging.slice(..16);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |r| {
        let _ = tx.send(r);
    });
    let _ = exec.device.poll(wgpu::PollType::wait_indefinitely());
    rx.recv().unwrap().expect("map astc6x6 probe");
    let px = slice.get_mapped_range().expect("mapped range");
    // px0: u=508.5/512 -> RED (would be GREEN if rounded to 516!)
    assert!(
        px[0] > 240 && px[1] < 15,
        "px0 expected RED, got {:?}",
        &px[0..4]
    );
    // px1: u=510.5/512 -> GREEN
    assert!(
        px[4] < 15 && px[5] > 240,
        "px1 expected GREEN, got {:?}",
        &px[4..8]
    );
    // px2: u=1.0+1.5/512 (Repeat) -> RED
    assert!(
        px[8] > 240 && px[9] < 15,
        "px2 expected RED, got {:?}",
        &px[8..12]
    );
    // px3: lod 1 -> BLUE
    assert!(
        px[12] < 15 && px[13] < 15 && px[14] > 240,
        "px3 expected BLUE, got {:?}",
        &px[12..16]
    );
    drop(px);
    staging.unmap();
    exec.destroy_texture(901);
}
