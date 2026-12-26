use serde_json::Value;
use wgpu::util::DeviceExt;

use super::{RhiCaptureOptions, RhiTapeRecorderController};
use crate::codec::{TapeCompressionMode, TAPE_MAGIC, TAPE_PREAMBLE_BYTES};

fn create_test_device() -> Option<(wgpu::Device, wgpu::Queue)> {
    let instance = wgpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        power_preference: wgpu::PowerPreference::HighPerformance,
        ..Default::default()
    }))
    .ok()?;
    pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
        label: Some("rhi-tape-recorder.test-device"),
        required_features: wgpu::Features::empty(),
        required_limits: wgpu::Limits::default(),
        experimental_features: wgpu::ExperimentalFeatures::disabled(),
        memory_hints: wgpu::MemoryHints::Performance,
        trace: wgpu::Trace::Off,
    }))
    .ok()
}

#[test]
fn captures_mid_stream_frame_with_preallocated_resources_and_dropped_shader() {
    let Some((device, queue)) = create_test_device() else {
        eprintln!("skipping GPU test: no wgpu adapter available");
        return;
    };

    let controller = RhiTapeRecorderController::install(&device, wgpu::TextureFormat::Rgba8Unorm);

    // Pre-capture Frame 0 (Idle): allocate shader, pipeline, vertex buffer, uniform texture,
    // AND drop the ShaderModule + PipelineLayout handles before arming to verify parent recipe retention!
    let pre_vb = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("pre.vb"),
        contents: &bytemuck_f32s(&[-1.0, -1.0, 3.0, -1.0, -1.0, 3.0]),
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_SRC,
    });
    let unused_buf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("pre.unused"),
        contents: &[9u8; 64],
        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
    });

    let pre_tex = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("pre.albedo"),
        size: wgpu::Extent3d {
            width: 2,
            height: 2,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    queue.write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &pre_tex,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &[
            255, 0, 0, 255, 0, 255, 0, 255, // row 0
            0, 0, 255, 255, 255, 255, 0, 255, // row 1
        ],
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(8),
            rows_per_image: Some(2),
        },
        wgpu::Extent3d {
            width: 2,
            height: 2,
            depth_or_array_layers: 1,
        },
    );
    let pre_tex_view = pre_tex.create_view(&wgpu::TextureViewDescriptor::default());
    let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("pre.bgl"),
        entries: &[wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        }],
    });
    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("pre.bg"),
        layout: &bgl,
        entries: &[wgpu::BindGroupEntry {
            binding: 0,
            resource: wgpu::BindingResource::TextureView(&pre_tex_view),
        }],
    });

    let pipeline = {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("pre.shader"),
            source: wgpu::ShaderSource::Wgsl(
                r#"
                @group(0) @binding(0) var t_albedo: texture_2d<f32>;
                @vertex
                fn vs(@location(0) p: vec2<f32>) -> @builtin(position) vec4<f32> {
                    return vec4<f32>(p, 0.0, 1.0);
                }
                @fragment
                fn fs() -> @location(0) vec4<f32> {
                    return textureLoad(t_albedo, vec2<i32>(0, 0), 0);
                }
                "#
                .into(),
            ),
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("pre.pl"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("pre.pipe"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: 8,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &[wgpu::VertexAttribute {
                        format: wgpu::VertexFormat::Float32x2,
                        offset: 0,
                        shader_location: 0,
                    }],
                })],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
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
            multiview_mask: None,
            cache: None,
        })
        // `shader` and `pl` drop here in Idle!
    };

    let target = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("pre.target"),
        size: wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });

    // Run Frame 0 in Idle (unarmed).
    controller.on_frame_begin(&device, &queue);
    {
        let tv = target.create_view(&wgpu::TextureViewDescriptor::default());
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        {
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("idle.pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &tv,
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
            rp.set_pipeline(&pipeline);
            rp.set_bind_group(0, &bg, &[]);
            rp.set_vertex_buffer(0, pre_vb.slice(..));
            rp.draw(0..3, 0..1);
        }
        queue.submit([enc.finish()]);
    }
    controller.on_frame_end(&device, &queue);

    // Arm capture for Frame 1!
    let capture_id = controller.arm(RhiCaptureOptions::default()).expect("arm");
    assert!(controller.take_capture(capture_id).is_none());

    controller.on_frame_begin(&device, &queue);
    {
        // Drop `unused_buf` mid-capture to verify orphaned pre-capture destroy pruning!
        drop(unused_buf);

        // Create `tv` and drop it BEFORE `queue.submit` to verify pre-submit DropTextureView handling!
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        {
            let tv = target.create_view(&wgpu::TextureViewDescriptor::default());
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("captured.pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &tv,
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
            rp.set_pipeline(&pipeline);
            rp.set_bind_group(0, &bg, &[]);
            rp.set_vertex_buffer(0, pre_vb.slice(..));
            rp.draw(0..3, 0..1);
        }
        queue.submit([enc.finish()]);
    }
    controller.on_frame_end(&device, &queue);

    let bytes = controller
        .take_capture(capture_id)
        .expect("capture finished")
        .expect("capture ok");
    assert_eq!(&bytes[0..7], TAPE_MAGIC);
    let json_len = u32::from_le_bytes(bytes[7..11].try_into().unwrap()) as usize;
    let payload_len = u32::from_le_bytes(bytes[11..15].try_into().unwrap()) as usize;
    assert_eq!(TAPE_PREAMBLE_BYTES + json_len + payload_len, bytes.len());

    let index: Value =
        serde_json::from_slice(&bytes[TAPE_PREAMBLE_BYTES..TAPE_PREAMBLE_BYTES + json_len])
            .expect("json index");
    let bootstrap = index["bootstrap"].as_array().expect("bootstrap array");
    let events = index["events"].as_array().expect("events array");

    // Dropped `shader` and `pl` from Idle Frame 0 must still be present in topological bootstrap!
    assert!(bootstrap.iter().any(|b| b["kind"] == "shader-module"));
    assert!(bootstrap
        .iter()
        .any(|b| b["create"]["kind"] == "createPipelineLayout"));
    assert!(bootstrap
        .iter()
        .any(|b| b["create"]["kind"] == "createRenderPipeline"));
    // Pre-capture VB and 2x2 albedo texture must carry non-empty `initialData` snapshots!
    assert!(bootstrap
        .iter()
        .any(|b| b["kind"] == "buffer" && !b["initialData"].as_array().unwrap().is_empty()));
    assert!(bootstrap.iter().any(|b| {
        b["kind"] == "texture"
            && b["create"]["desc"]["size"]["width"] == 2
            && b["initialData"][0]["byteLength"] == 16
    }));
    // Unused dropped pre-capture buffer must NOT pollute bootstrap or emit orphaned destroyBuffer!
    assert!(!events.iter().any(|e| e["kind"] == "destroyBuffer"));
    assert_eq!(events.last().unwrap()["kind"], "frameMark");
}

#[test]
fn snapshots_non_copy_src_depth32float_and_enforces_byte_budget_and_render_bundles() {
    let Some((device, queue)) = create_test_device() else {
        return;
    };
    let controller = RhiTapeRecorderController::install(&device, wgpu::TextureFormat::Rgba8Unorm);

    // 1. Create a Depth32Float texture WITHOUT COPY_SRC (only RENDER_ATTACHMENT | TEXTURE_BINDING)
    //    and clear it to 0.375 on Frame 0 so Frame 1 must snapshot it via internal depth-blit!
    let depth_tex = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("pre.depth-no-copysrc"),
        size: wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Depth32Float,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    });
    let depth_view = depth_tex.create_view(&wgpu::TextureViewDescriptor::default());

    // 2. Oversized buffer exceeding max_resource_bytes -> must report `seed: "omitted"`, `initialData: []`.
    let oversized_buf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("pre.oversized"),
        contents: &[7u8; 512],
        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
    });

    // 3. RenderBundle created in Idle Frame 0 and executed on Frame 1.
    let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("bundle.bgl"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Depth,
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
        ],
    });
    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("bundle.bg"),
        layout: &bgl,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&depth_view),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: oversized_buf.as_entire_binding(),
            },
        ],
    });
    let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("bundle.shader"),
        source: wgpu::ShaderSource::Wgsl(
            r#"
            @group(0) @binding(0) var d_tex: texture_depth_2d;
            @group(0) @binding(1) var<storage, read> s_buf: array<u32>;
            @vertex
            fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
                let x = f32((vi << 1u) & 2u);
                let y = f32(vi & 2u);
                return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
            }
            @fragment
            fn fs() -> @location(0) vec4<f32> {
                let d = textureLoad(d_tex, vec2<i32>(0, 0), 0);
                return vec4<f32>(d, f32(s_buf[0] & 1u), 0.0, 1.0);
            }
            "#
            .into(),
        ),
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("bundle.pl"),
        bind_group_layouts: &[Some(&bgl)],
        immediate_size: 0,
    });
    let pipe = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("bundle.pipe"),
        layout: Some(&pl),
        vertex: wgpu::VertexState {
            module: &shader,
            entry_point: Some("vs"),
            compilation_options: Default::default(),
            buffers: &[],
        },
        primitive: Default::default(),
        depth_stencil: None,
        multisample: Default::default(),
        fragment: Some(wgpu::FragmentState {
            module: &shader,
            entry_point: Some("fs"),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format: wgpu::TextureFormat::Rgba8Unorm,
                blend: None,
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        multiview_mask: None,
        cache: None,
    });
    let mut rbe = device.create_render_bundle_encoder(&wgpu::RenderBundleEncoderDescriptor {
        label: Some("pre.bundle"),
        color_formats: &[Some(wgpu::TextureFormat::Rgba8Unorm)],
        depth_stencil: None,
        sample_count: 1,
        multiview: None,
    });
    rbe.set_pipeline(&pipe);
    rbe.set_bind_group(0, &bg, &[]);
    rbe.draw(0..3, 0..1);
    let bundle = rbe.finish(&wgpu::RenderBundleDescriptor {
        label: Some("pre.bundle"),
    });

    let color_out = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("pre.color"),
        size: wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });

    // Frame 0 (Idle): clear depth to 0.375.
    controller.on_frame_begin(&device, &queue);
    {
        let mut enc = device.create_command_encoder(&Default::default());
        {
            let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("clear-depth"),
                color_attachments: &[],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &depth_view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0.375),
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        queue.submit([enc.finish()]);
    }
    controller.on_frame_end(&device, &queue);

    // Arm Frame 1 with max_resource_bytes = 256 so 4x4 Depth32Float (64 B) is seeded via depth-blit,
    // while 512 B `oversized_buf` gets `seed: "omitted"`.
    let cid = controller
        .arm(RhiCaptureOptions {
            frames: 1,
            max_resource_bytes: 256,
            byte_budget: 1024,
            compression: TapeCompressionMode::None,
            output_path: None,
        })
        .expect("arm");

    controller.on_frame_begin(&device, &queue);
    {
        let color_view = color_out.create_view(&Default::default());
        let mut enc = device.create_command_encoder(&Default::default());
        {
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("bundle-exec"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &color_view,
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
            rp.execute_bundles([&bundle]);
        }
        queue.submit([enc.finish()]);
    }
    controller.on_frame_end(&device, &queue);

    let bytes = controller.take_capture(cid).unwrap().unwrap();
    let json_len = u32::from_le_bytes(bytes[7..11].try_into().unwrap()) as usize;
    let index: Value =
        serde_json::from_slice(&bytes[TAPE_PREAMBLE_BYTES..TAPE_PREAMBLE_BYTES + json_len])
            .unwrap();
    let payload = &bytes[TAPE_PREAMBLE_BYTES + json_len..];

    let bootstrap = index["bootstrap"].as_array().unwrap();
    let depth_boot = bootstrap
        .iter()
        .find(|b| b["create"]["desc"]["format"] == "depth32float")
        .expect("depth32float bootstrap");
    assert_eq!(depth_boot["initialData"][0]["byteLength"], 64);
    // Verify actual blitted f32 depth value == 0.375!
    let depth_hash = depth_boot["initialData"][0]["hash"].as_str().unwrap();
    let blob_meta = index["blobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["hash"] == depth_hash)
        .unwrap();
    let off = blob_meta["offset"].as_u64().unwrap() as usize;
    let first_f32 = f32::from_le_bytes(payload[off..off + 4].try_into().unwrap());
    assert!(
        (first_f32 - 0.375).abs() < 1e-5,
        "expected 0.375, got {first_f32}"
    );

    let omitted_boot = bootstrap
        .iter()
        .find(|b| b["kind"] == "buffer" && b["create"]["desc"]["size"] == 512)
        .expect("oversized buffer bootstrap");
    assert_eq!(omitted_boot["seed"], "omitted");
    assert!(omitted_boot["initialData"].as_array().unwrap().is_empty());

    let events = index["events"].as_array().unwrap();
    let reset_count = events
        .iter()
        .filter(|e| e["kind"] == "resetRenderState")
        .count();
    assert_eq!(
        reset_count, 2,
        "ExecuteBundle must emit entry + exit resetRenderState"
    );
    assert!(events.iter().any(|e| e["kind"] == "draw"));
}

#[test]
fn captures_pre_built_blas_and_tlas_in_topological_order_when_tlas_created_before_blas() {
    let instance = wgpu::Instance::default();
    let Ok(adapter) = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        power_preference: wgpu::PowerPreference::HighPerformance,
        ..Default::default()
    })) else {
        return;
    };
    if !adapter
        .features()
        .contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY)
    {
        eprintln!("skipping HWRT BLAS/TLAS trace test: adapter lacks EXPERIMENTAL_RAY_QUERY");
        return;
    }
    let Ok((device, queue)) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
        label: Some("rhi-tape-recorder.hwrt-device"),
        required_features: wgpu::Features::EXPERIMENTAL_RAY_QUERY,
        required_limits: adapter.limits(),
        experimental_features: unsafe { wgpu::ExperimentalFeatures::enabled() },
        memory_hints: wgpu::MemoryHints::Performance,
        trace: wgpu::Trace::Off,
    })) else {
        return;
    };

    let controller = RhiTapeRecorderController::install(&device, wgpu::TextureFormat::Rgba8Unorm);

    // Intentionally create TLAS *before* BLAS so plain creation-time ordering would be broken!
    let mut tlas = device.create_tlas(&wgpu::CreateTlasDescriptor {
        label: Some("pre.tlas"),
        max_instances: 2,
        flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
        update_mode: wgpu::AccelerationStructureUpdateMode::Build,
    });

    let tri_vb = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("pre.blas.vb"),
        contents: &bytemuck_f32s(&[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]),
        usage: wgpu::BufferUsages::VERTEX
            | wgpu::BufferUsages::BLAS_INPUT
            | wgpu::BufferUsages::COPY_SRC,
    });
    let geom_size = wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count: 3,
        index_format: None,
        index_count: None,
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    let blas = device.create_blas(
        &wgpu::CreateBlasDescriptor {
            label: Some("pre.blas"),
            flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
            update_mode: wgpu::AccelerationStructureUpdateMode::Build,
        },
        wgpu::BlasGeometrySizeDescriptors::Triangles {
            descriptors: vec![geom_size.clone()],
        },
    );
    tlas[0] = Some(wgpu::TlasInstance::new(
        &blas,
        [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0],
        7,
        0xff,
    ));

    // Build BLAS + TLAS during Idle Frame 0!
    controller.on_frame_begin(&device, &queue);
    {
        let mut enc = device.create_command_encoder(&Default::default());
        enc.build_acceleration_structures(
            std::iter::once(&wgpu::BlasBuildEntry {
                blas: &blas,
                geometry: wgpu::BlasGeometries::TriangleGeometries(vec![
                    wgpu::BlasTriangleGeometry {
                        size: &geom_size,
                        vertex_buffer: &tri_vb,
                        first_vertex: 0,
                        vertex_stride: 12,
                        index_buffer: None,
                        first_index: None,
                        transform_buffer: None,
                        transform_buffer_offset: None,
                    },
                ]),
            }),
            std::iter::once(&tlas),
        );
        queue.submit([enc.finish()]);
    }
    controller.on_frame_end(&device, &queue);

    let out_buf = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("pre.rt-out"),
        size: 16,
        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
        mapped_at_creation: false,
    });
    let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("rt.bgl"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::COMPUTE,
                ty: wgpu::BindingType::AccelerationStructure {
                    vertex_return: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: wgpu::ShaderStages::COMPUTE,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: false },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
        ],
    });
    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("rt.bg"),
        layout: &bgl,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: tlas.as_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: out_buf.as_entire_binding(),
            },
        ],
    });
    let cs = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("rt.cs"),
        source: wgpu::ShaderSource::Wgsl(
            r#"
            enable wgpu_ray_query;
            @group(0) @binding(0) var acc: acceleration_structure;
            @group(0) @binding(1) var<storage, read_write> out_hit: array<u32>;
            @compute @workgroup_size(1)
            fn main() {
                var rq: ray_query;
                rayQueryInitialize(&rq, acc, RayDesc(0u, 0xffu, 0.01, 100.0, vec3<f32>(0.25, 0.25, -1.0), vec3<f32>(0.0, 0.0, 1.0)));
                rayQueryProceed(&rq);
                let inter = rayQueryGetCommittedIntersection(&rq);
                out_hit[0] = inter.kind;
            }
            "#
            .into(),
        ),
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("rt.pl"),
        bind_group_layouts: &[Some(&bgl)],
        immediate_size: 0,
    });
    let cpipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("rt.pipe"),
        layout: Some(&pl),
        module: &cs,
        entry_point: Some("main"),
        compilation_options: Default::default(),
        cache: None,
    });

    // Arm Frame 1 (compute ray query ONLY — no AS build on Frame 1!).
    let cid = controller.arm(RhiCaptureOptions::default()).expect("arm");
    controller.on_frame_begin(&device, &queue);
    {
        let mut enc = device.create_command_encoder(&Default::default());
        {
            let mut cp = enc.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("rt.dispatch"),
                timestamp_writes: None,
            });
            cp.set_pipeline(&cpipe);
            cp.set_bind_group(0, &bg, &[]);
            cp.dispatch_workgroups(1, 1, 1);
        }
        queue.submit([enc.finish()]);
    }
    controller.on_frame_end(&device, &queue);

    let bytes = controller.take_capture(cid).unwrap().unwrap();
    let json_len = u32::from_le_bytes(bytes[7..11].try_into().unwrap()) as usize;
    let index: Value =
        serde_json::from_slice(&bytes[TAPE_PREAMBLE_BYTES..TAPE_PREAMBLE_BYTES + json_len])
            .unwrap();
    let bootstrap = index["bootstrap"].as_array().unwrap();

    let vb_pos = bootstrap
        .iter()
        .position(|b| b["create"]["desc"]["label"] == "pre.blas.vb")
        .expect("blas vb in bootstrap");
    let blas_pos = bootstrap
        .iter()
        .position(|b| b["create"]["kind"] == "createBlas")
        .expect("blas in bootstrap");
    let tlas_pos = bootstrap
        .iter()
        .position(|b| b["create"]["kind"] == "createTlas")
        .expect("tlas in bootstrap");

    assert!(vb_pos < blas_pos, "geometry VB must precede createBlas");
    assert!(
        blas_pos < tlas_pos,
        "createBlas must precede createTlas even when TLAS was allocated earlier!"
    );
    assert_eq!(
        bootstrap[blas_pos]["create"]["build"]["geometries"][0]["vertexStride"],
        12
    );
    assert_eq!(
        bootstrap[tlas_pos]["create"]["build"]["instances"][0]["customIndex"],
        7
    );
}

#[test]
fn rbw_history_not_starved_by_static_textures_and_wbr_pruned_and_unreferenced_skipped() {
    let Some((device, queue)) = create_test_device() else {
        return;
    };
    let controller = RhiTapeRecorderController::install(&device, wgpu::TextureFormat::Rgba8Unorm);

    // 1. Allocate LARGE static PBR textures FIRST (low entry_id) — previously these consumed
    //    the entire budget and starved late-allocated temporal history textures!
    let static_big = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("static.big"),
        size: wgpu::Extent3d {
            width: 64,
            height: 64,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let static_big_bytes = vec![0x33u8; 64 * 64 * 4]; // 16 KiB
    queue.write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &static_big,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &static_big_bytes,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(64 * 4),
            rows_per_image: Some(64),
        },
        wgpu::Extent3d {
            width: 64,
            height: 64,
            depth_or_array_layers: 1,
        },
    );
    let static_unreferenced = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("static.unreferenced"),
        size: wgpu::Extent3d {
            width: 64,
            height: 64,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let _keep_unref_alive = &static_unreferenced;

    // 2. Late-allocated small temporal history texture (64 B) — RBW then overwritten in-place!
    let hist_gi = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("hist.gi"),
        size: wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    // Blue overwrite source used at end of Frame 1 to mutate `hist.gi` AFTER it is read.
    let overwrite_src = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("hist.overwrite-src"),
        size: wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let blue_4x4: Vec<u8> = [0u8, 0, 255, 255].repeat(16);
    queue.write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &overwrite_src,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &blue_4x4,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(16),
            rows_per_image: Some(4),
        },
        wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
    );

    // 3. WBR transient color target (32x32 = 4096 B) & 2-cascade shadow array (16x16x2 = 2048 B).
    let transient_hdr = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("transient.hdr"),
        size: wgpu::Extent3d {
            width: 32,
            height: 32,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let transient_csm = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("transient.csm"),
        size: wgpu::Extent3d {
            width: 16,
            height: 16,
            depth_or_array_layers: 2,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Depth32Float,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });

    let hist_view = hist_gi.create_view(&Default::default());
    let static_big_view = static_big.create_view(&Default::default());
    let csm_all_view = transient_csm.create_view(&wgpu::TextureViewDescriptor {
        dimension: Some(wgpu::TextureViewDimension::D2Array),
        ..Default::default()
    });
    let csm_layer0 = transient_csm.create_view(&wgpu::TextureViewDescriptor {
        dimension: Some(wgpu::TextureViewDimension::D2),
        base_array_layer: 0,
        array_layer_count: Some(1),
        ..Default::default()
    });
    let csm_layer1 = transient_csm.create_view(&wgpu::TextureViewDescriptor {
        dimension: Some(wgpu::TextureViewDimension::D2),
        base_array_layer: 1,
        array_layer_count: Some(1),
        ..Default::default()
    });
    let hdr_view = transient_hdr.create_view(&Default::default());

    let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("rbw.bgl"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: false },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: false },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 2,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Depth,
                    view_dimension: wgpu::TextureViewDimension::D2Array,
                    multisampled: false,
                },
                count: None,
            },
        ],
    });
    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("rbw.bg"),
        layout: &bgl,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&hist_view),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::TextureView(&static_big_view),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: wgpu::BindingResource::TextureView(&csm_all_view),
            },
        ],
    });
    let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("rbw.shader"),
        source: wgpu::ShaderSource::Wgsl(
            r#"
            @group(0) @binding(0) var t_hist: texture_2d<f32>;
            @group(0) @binding(1) var t_static: texture_2d<f32>;
            @group(0) @binding(2) var t_csm: texture_depth_2d_array;
            @vertex
            fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
                let x = f32((vi << 1u) & 2u);
                let y = f32(vi & 2u);
                return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
            }
            @fragment
            fn fs() -> @location(0) vec4<f32> {
                let h = textureLoad(t_hist, vec2<i32>(0, 0), 0);
                let s = textureLoad(t_static, vec2<i32>(0, 0), 0);
                let d = textureLoad(t_csm, vec2<i32>(0, 0), 0, 0);
                return vec4<f32>(h.r, s.g, d, 1.0);
            }
            "#
            .into(),
        ),
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("rbw.pl"),
        bind_group_layouts: &[Some(&bgl)],
        immediate_size: 0,
    });
    let pipe = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("rbw.pipe"),
        layout: Some(&pl),
        vertex: wgpu::VertexState {
            module: &shader,
            entry_point: Some("vs"),
            compilation_options: Default::default(),
            buffers: &[],
        },
        primitive: Default::default(),
        depth_stencil: None,
        multisample: Default::default(),
        fragment: Some(wgpu::FragmentState {
            module: &shader,
            entry_point: Some("fs"),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format: wgpu::TextureFormat::Rgba8Unorm,
                blend: None,
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        multiview_mask: None,
        cache: None,
    });

    let seed_hist_red = || {
        let mut enc = device.create_command_encoder(&Default::default());
        {
            let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("seed-hist-red"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &hist_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::RED),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        queue.submit([enc.finish()]);
    };

    let run_frame = || {
        controller.on_frame_begin(&device, &queue);
        let mut enc = device.create_command_encoder(&Default::default());
        // Clear both CSM cascades before any read -> WBR across layers!
        for (lbl, view) in [("csm.0", &csm_layer0), ("csm.1", &csm_layer1)] {
            let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some(lbl),
                color_attachments: &[],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0.5),
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        // Clear transient.hdr and read hist.gi + static.big + transient.csm.
        {
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("main.lighting"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &hdr_view,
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
            rp.set_pipeline(&pipe);
            rp.set_bind_group(0, &bg, &[]);
            rp.draw(0..3, 0..1);
        }
        // Overwrite hist.gi in-place AFTER it was read!
        enc.copy_texture_to_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &overwrite_src,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyTextureInfo {
                texture: &hist_gi,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::Extent3d {
                width: 4,
                height: 4,
                depth_or_array_layers: 1,
            },
        );
        queue.submit([enc.finish()]);
        controller.on_frame_end(&device, &queue);
    };

    // Idle Frame 0: seed `hist.gi` to RED.
    controller.on_frame_begin(&device, &queue);
    seed_hist_red();
    controller.on_frame_end(&device, &queue);

    // Capture A: tight 4096 B budget (smaller than 16 KiB `static.big`!).
    // `hist.gi` (64 B) MUST be seeded with pre-frame RED bytes, NOT starved by `static.big`!
    let cid_a = controller
        .arm(RhiCaptureOptions {
            frames: 1,
            max_resource_bytes: 32 * 1024,
            byte_budget: 4096,
            compression: TapeCompressionMode::None,
            output_path: None,
        })
        .expect("arm A");
    run_frame();

    let bytes_a = controller.take_capture(cid_a).unwrap().unwrap();
    let json_len_a = u32::from_le_bytes(bytes_a[7..11].try_into().unwrap()) as usize;
    let idx_a: Value =
        serde_json::from_slice(&bytes_a[TAPE_PREAMBLE_BYTES..TAPE_PREAMBLE_BYTES + json_len_a])
            .unwrap();
    let payload_a = &bytes_a[TAPE_PREAMBLE_BYTES + json_len_a..];
    let boot_a = idx_a["bootstrap"].as_array().unwrap();

    assert!(
        !boot_a
            .iter()
            .any(|b| b["create"]["desc"]["label"] == "static.unreferenced"),
        "unreferenced static texture must not appear in bootstrap"
    );
    let hist_boot_a = boot_a
        .iter()
        .find(|b| b["create"]["desc"]["label"] == "hist.gi")
        .expect("hist.gi in bootstrap");
    assert_eq!(hist_boot_a["initialData"][0]["byteLength"], 64);
    let hist_hash = hist_boot_a["initialData"][0]["hash"].as_str().unwrap();
    let hist_blob = idx_a["blobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["hash"] == hist_hash)
        .unwrap();
    let off = hist_blob["offset"].as_u64().unwrap() as usize;
    assert_eq!(
        &payload_a[off..off + 4],
        &[255, 0, 0, 255],
        "hist.gi seed must retain pre-frame RED bytes, not post-frame overwritten BLUE"
    );

    for wbr_label in ["transient.hdr", "transient.csm"] {
        let b = boot_a
            .iter()
            .find(|e| e["create"]["desc"]["label"] == wbr_label)
            .unwrap_or_else(|| panic!("{wbr_label} in bootstrap"));
        assert!(
            b["initialData"].as_array().unwrap().is_empty(),
            "WBR {wbr_label} must have empty initialData"
        );
        assert_eq!(
            b["seed"], "written",
            "WBR {wbr_label} must report seed: 'written'"
        );
    }

    let big_boot_a = boot_a
        .iter()
        .find(|b| b["create"]["desc"]["label"] == "static.big")
        .expect("static.big in bootstrap");
    assert_eq!(big_boot_a["seed"], "omitted");

    // Capture B: re-seed `hist.gi` to RED, arm with 17 KiB budget.
    // Because `transient.hdr` (4 KiB) + `transient.csm` (2 KiB) are pruned as WBR, their
    // budget is reclaimed so BOTH `hist.gi` (64 B) AND `static.big` (16 KiB) fit!
    controller.on_frame_begin(&device, &queue);
    seed_hist_red();
    controller.on_frame_end(&device, &queue);

    let cid_b = controller
        .arm(RhiCaptureOptions {
            frames: 1,
            max_resource_bytes: 32 * 1024,
            byte_budget: 17 * 1024,
            compression: TapeCompressionMode::None,
            output_path: None,
        })
        .expect("arm B");
    run_frame();

    let bytes_b = controller.take_capture(cid_b).unwrap().unwrap();
    let json_len_b = u32::from_le_bytes(bytes_b[7..11].try_into().unwrap()) as usize;
    let idx_b: Value =
        serde_json::from_slice(&bytes_b[TAPE_PREAMBLE_BYTES..TAPE_PREAMBLE_BYTES + json_len_b])
            .unwrap();
    let payload_b = &bytes_b[TAPE_PREAMBLE_BYTES + json_len_b..];
    let boot_b = idx_b["bootstrap"].as_array().unwrap();

    let big_boot_b = boot_b
        .iter()
        .find(|b| b["create"]["desc"]["label"] == "static.big")
        .expect("static.big in bootstrap B");
    assert_eq!(big_boot_b["initialData"][0]["byteLength"], 16384);
    assert!(big_boot_b.get("seed").is_none());
    let big_hash = big_boot_b["initialData"][0]["hash"].as_str().unwrap();
    let big_blob = idx_b["blobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["hash"] == big_hash)
        .unwrap();
    let big_off = big_blob["offset"].as_u64().unwrap() as usize;
    assert_eq!(payload_b[big_off], 0x33);
}

#[test]
fn partial_write_and_load_op_load_and_write_only_storage_preserve_pre_frame_seeds() {
    let Some((device, queue)) = create_test_device() else {
        return;
    };
    let controller = RhiTapeRecorderController::install(&device, wgpu::TextureFormat::Rgba8Unorm);

    // 1. Buffer that gets a PARTIAL writeBuffer (16 / 64 B) -> MUST stay seeded!
    let partial_buf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("buf.partial"),
        contents: &[0xAAu8; 64],
        usage: wgpu::BufferUsages::STORAGE
            | wgpu::BufferUsages::COPY_DST
            | wgpu::BufferUsages::COPY_SRC,
    });
    // 2. Buffer that gets a FULL writeBuffer (64 / 64 B) before read -> WBR pruned!
    let full_buf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("buf.full-wbr"),
        contents: &[0xBBu8; 64],
        usage: wgpu::BufferUsages::UNIFORM
            | wgpu::BufferUsages::COPY_DST
            | wgpu::BufferUsages::COPY_SRC,
    });
    // 3. StorageTexture bound WriteOnly in compute (sparse tile write!) -> MUST stay seeded!
    let sparse_atlas = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("tex.sparse-writeonly"),
        size: wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::STORAGE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    queue.write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &sparse_atlas,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &[0x44u8; 64],
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(16),
            rows_per_image: Some(4),
        },
        wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
    );
    // 4. Render target loaded with LoadOp::Load -> MUST stay seeded!
    let load_target = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("tex.load-op-load"),
        size: wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });

    let sparse_view = sparse_atlas.create_view(&Default::default());
    let load_view = load_target.create_view(&Default::default());

    let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("safety.bgl"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::COMPUTE,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: wgpu::ShaderStages::COMPUTE,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 2,
                visibility: wgpu::ShaderStages::COMPUTE,
                ty: wgpu::BindingType::StorageTexture {
                    access: wgpu::StorageTextureAccess::WriteOnly,
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    view_dimension: wgpu::TextureViewDimension::D2,
                },
                count: None,
            },
        ],
    });
    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("safety.bg"),
        layout: &bgl,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: partial_buf.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: full_buf.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: wgpu::BindingResource::TextureView(&sparse_view),
            },
        ],
    });
    let cs = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("safety.cs"),
        source: wgpu::ShaderSource::Wgsl(
            r#"
            @group(0) @binding(0) var<storage, read> b_partial: array<u32>;
            @group(0) @binding(1) var<uniform> b_full: vec4<u32>;
            @group(0) @binding(2) var t_sparse: texture_storage_2d<rgba8unorm, write>;
            @compute @workgroup_size(1)
            fn main() {
                let v = f32((b_partial[4] ^ b_full.x) & 255u) / 255.0;
                textureStore(t_sparse, vec2<i32>(0, 0), vec4<f32>(v, 0.0, 0.0, 1.0));
            }
            "#
            .into(),
        ),
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("safety.pl"),
        bind_group_layouts: &[Some(&bgl)],
        immediate_size: 0,
    });
    let cpipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("safety.cpipe"),
        layout: Some(&pl),
        module: &cs,
        entry_point: Some("main"),
        compilation_options: Default::default(),
        cache: None,
    });

    // Idle Frame 0: verify idle path + initialize load_target.
    assert!(controller.is_idle());
    controller.on_frame_begin(&device, &queue);
    {
        let mut enc = device.create_command_encoder(&Default::default());
        {
            let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("init-load-target"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &load_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::GREEN),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        queue.submit([enc.finish()]);
    }
    controller.on_frame_end(&device, &queue);
    assert!(controller.is_idle());

    let cid = controller
        .arm(RhiCaptureOptions {
            frames: 1,
            max_resource_bytes: 1024 * 1024,
            byte_budget: 1024 * 1024,
            compression: TapeCompressionMode::None,
            output_path: None,
        })
        .expect("arm");
    controller.on_frame_begin(&device, &queue);
    queue.write_buffer(&partial_buf, 0, &[0x11u8; 16]); // partial!
    queue.write_buffer(&full_buf, 0, &[0x22u8; 64]); // full WBR!
    {
        let mut enc = device.create_command_encoder(&Default::default());
        {
            let mut cp = enc.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("safety.compute"),
                timestamp_writes: None,
            });
            cp.set_pipeline(&cpipe);
            cp.set_bind_group(0, &bg, &[]);
            cp.dispatch_workgroups(1, 1, 1);
        }
        {
            let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("safety.load-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &load_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        queue.submit([enc.finish()]);
    }
    controller.on_frame_end(&device, &queue);
    assert!(controller.is_idle());

    let bytes = controller.take_capture(cid).unwrap().unwrap();
    let json_len = u32::from_le_bytes(bytes[7..11].try_into().unwrap()) as usize;
    let idx: Value =
        serde_json::from_slice(&bytes[TAPE_PREAMBLE_BYTES..TAPE_PREAMBLE_BYTES + json_len])
            .unwrap();
    let boot = idx["bootstrap"].as_array().unwrap();

    let find = |lbl: &str| {
        boot.iter()
            .find(|b| b["create"]["desc"]["label"] == lbl)
            .unwrap_or_else(|| panic!("missing {lbl} in bootstrap"))
    };

    // Partial writeBuffer -> MUST stay seeded (64 B).
    assert_eq!(find("buf.partial")["initialData"][0]["byteLength"], 64);
    // Full writeBuffer before read -> WBR pruned with seed: 'written'.
    assert!(find("buf.full-wbr")["initialData"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(find("buf.full-wbr")["seed"], "written");
    // WriteOnly storage texture (sparse write) -> MUST stay seeded (64 B).
    assert_eq!(
        find("tex.sparse-writeonly")["initialData"][0]["byteLength"],
        64
    );
    // LoadOp::Load render target -> MUST stay seeded (64 B).
    assert_eq!(find("tex.load-op-load")["initialData"][0]["byteLength"], 64);
}

fn bytemuck_f32s(vals: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vals.len() * 4);
    for v in vals {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

mod idle_acceleration_builds {
    use crate::*;
    use wgc::id::{Marker, PointerId};
    use wgc::ray_tracing::{OwnedTlasInstance, OwnedTlasPackage};

    type Inst = OwnedTlasInstance<PointerReferences>;
    type Tlas = OwnedTlasPackage<PointerReferences>;
    fn ptr<T: Marker>(p: usize) -> PointerId<T> {
        PointerId::PointerId(NonZeroUsize::new(p).unwrap(), std::marker::PhantomData)
    }

    fn insert(t: &mut ResourceTable, p: usize, ns: ResourceNamespace, handle: &str) -> EntryId {
        t.insert_resource(
            ns,
            NonZeroUsize::new(p).unwrap(),
            handle.into(),
            json!({"kind":ns.bootstrap_kind().unwrap(), "handleId":handle}),
            vec![],
            false,
            None,
            None,
            None,
            None,
        )
    }
    fn row(p: usize, i: u32) -> Option<Inst> {
        Some(Inst {
            blas: ptr(p),
            transform: std::array::from_fn(|k| i as f32 / 31.0 + k as f32 * 0.2),
            custom_data: i,
            mask: ((i as u8).wrapping_add(7)),
        })
    }
    fn pkg(rows: Vec<Option<Inst>>) -> Tlas {
        Tlas {
            tlas: ptr(1),
            instances: rows,
            lowest_unmodified: 0,
        }
    }
    fn setup() -> (ResourceTable, EntryId, EntryId, EntryId) {
        let mut t = ResourceTable::new();
        let id = insert(&mut t, 1, ResourceNamespace::Tlas, "tlas:1");
        let a = insert(&mut t, 11, ResourceNamespace::Blas, "blas:1");
        let b = insert(&mut t, 12, ResourceNamespace::Blas, "blas:2");
        (t, id, a, b)
    }
    fn boot(t: &ResourceTable, id: EntryId) -> Vec<Value> {
        t.build_topological_bootstrap(&HashSet::from([id]), &HashMap::new(), &mut HashSet::new())
    }
    fn check(t: &mut ResourceTable, id: EntryId, p: &Tlas) {
        let (_, expected) = translate_as_builds(t, &[], std::slice::from_ref(p));
        let before = boot(t, id);
        record_idle_as_builds(t, &[], std::slice::from_ref(p));
        let result = boot(t, id);
        if let Some((_, _, list, refs)) = expected.first() {
            let vals = &result.last().unwrap()["create"]["build"]["instances"];
            assert_eq!(
                serde_json::to_vec(list).unwrap(),
                serde_json::to_vec(vals).unwrap()
            );
            let mut unique = vec![];
            for &dep in refs {
                if !unique.contains(&dep) {
                    unique.push(dep)
                }
            }
            assert_eq!(
                t.entries[&id].last_as_build.as_ref().unwrap().build_deps,
                unique
            );
            assert_eq!(result.len(), unique.len() + 1);
        } else {
            assert_eq!(before, result);
        }
    }
    #[test]
    fn changing_sparse_dense_and_reordered_inputs() {
        let (mut t, id, a, b) = setup();
        let mut rows = (0..256)
            .map(|i| row(11 + (i % 2) as usize, i))
            .collect::<Vec<_>>();
        for step in 0..48 {
            if step % 8 == 0 {
                rows.rotate_right(81)
            }
            if step % 10 == 0 {
                rows.fill_with(|| row(12, step))
            }
            let k = step as usize * 17 % 256;
            rows[k] = if step % 3 == 1 { None } else { row(11, step) };
            check(&mut t, id, &pkg(rows.clone()));
        }
        check(&mut t, id, &pkg(vec![None, None]));
        assert_eq!((t.entries[&a].dependents, t.entries[&b].dependents), (0, 0));
        check(
            &mut t,
            id,
            &pkg(vec![row(11, 0), None, row(11, 1), row(12, 1)]),
        );
        assert_eq!((t.entries[&a].dependents, t.entries[&b].dependents), (1, 1));
    }
    #[test]
    fn unresolved_row_keeps_latest_whole_build_and_retries() {
        let (mut t, id, a, b) = setup();
        check(&mut t, id, &pkg(vec![row(11, 1), row(12, 2)]));
        let bad = pkg(vec![row(12, 7), row(13, 4)]);
        check(&mut t, id, &bad);
        assert_eq!((t.entries[&a].dependents, t.entries[&b].dependents), (1, 1));
        let c = insert(&mut t, 13, ResourceNamespace::Blas, "blas:3");
        check(&mut t, id, &bad);
        assert_eq!((t.entries[&a].dependents, t.entries[&c].dependents), (0, 1));
    }
    #[test]
    fn reuses_pointer_without_retargeting_retained_rows() {
        let (mut t, id, a, _) = setup();
        let p = pkg(vec![row(11, 0), None, row(11, 1)]);
        check(&mut t, id, &p);
        let old = boot(&t, id);
        t.mark_dropped(
            ResourceNamespace::Blas,
            NonZeroUsize::new(11).unwrap(),
            false,
        );
        let b = insert(&mut t, 11, ResourceNamespace::Blas, "blas:new");
        assert_eq!(boot(&t, id), old);
        check(&mut t, id, &p);
        assert!(!t.entries.contains_key(&a));
        assert_eq!(t.entries[&b].dependents, 1);
        t.mark_dropped(
            ResourceNamespace::Tlas,
            NonZeroUsize::new(1).unwrap(),
            false,
        );
        assert_eq!(t.entries[&b].dependents, 0);
    }
    #[test]
    fn reexport_preserves_signed_zero_nonfinite_and_small_changes() {
        let (mut t, id, _, _) = setup();
        let mut p = pkg(vec![row(11, 1)]);
        for f in [
            0.,
            -0.,
            f32::from_bits(1),
            f32::MAX,
            f32::NAN,
            f32::INFINITY,
            1.0,
            f32::from_bits(1f32.to_bits() + 1),
        ] {
            p.instances[0].as_mut().unwrap().transform[0] = f;
            check(&mut t, id, &p);
        }
        p.instances[0].as_mut().unwrap().mask = 0;
        check(&mut t, id, &p);
        p.instances[0].as_mut().unwrap().custom_data = 0xffffff;
        check(&mut t, id, &p);
    }
    #[test]
    fn refill_after_blas_drop_keeps_bootstrap_valid() {
        let (mut t, id, a, _) = setup();
        check(&mut t, id, &pkg(vec![row(11, 1)]));
        let orig = boot(&t, id);
        let recipe = t.entries[&id].last_as_build.clone().unwrap();
        t.mark_dropped(
            ResourceNamespace::Blas,
            NonZeroUsize::new(11).unwrap(),
            false,
        );
        t.update_as_build(id, recipe);
        let now = boot(&t, id);
        assert_eq!(now, orig);
        assert_eq!(t.entries[&a].dependents, 1);
    }

    #[test]
    fn retains_unchanged_transform_storage_but_replaces_a_moved_instance() {
        let (mut t, id, _, _) = setup();
        let mut p = pkg(vec![row(11, 1), row(11, 2)]);
        check(&mut t, id, &p);
        let first = |t: &ResourceTable| {
            let data = &t.entries[&id].last_as_build.as_ref().unwrap().payload;
            data["instances"][0]["transform"]
                .as_array()
                .unwrap()
                .as_ptr()
        };
        let same = first(&t);
        p.instances[1].as_mut().unwrap().transform[2] += 1.0;
        check(&mut t, id, &p);
        assert_eq!(same, first(&t));
    }

    #[test]
    fn armed_submit_tracks_latest_then_recording_still_serializes_every_build() {
        let (table, id, _, _) = setup();
        let mut inner = RecorderInner {
            next_capture_id: 8,
            device_features: wgt::Features::empty(),
            canvas_format: wgt::TextureFormat::Rgba8Unorm,
            table,
            armed: Some((7, Default::default())),
            recording: None,
            completed: HashMap::new(),
        };
        let command = |p: Tlas| Command::BuildAccelerationStructures {
            blas: Vec::new(),
            tlas: vec![p],
        };
        let a = pkg(vec![row(11, 5), None, row(12, 7)]);
        let b = pkg(vec![row(11, 4), row(11, 5)]);
        let c = pkg(vec![row(12, 8), row(11, 77)]);
        let translate = |p: &Tlas| {
            translate_as_builds(&inner.table, &[], std::slice::from_ref(p)).1[0]
                .2
                .clone()
        };
        let (av, bv, cv) = (translate(&a), translate(&b), translate(&c));
        handle_trace_action(&mut inner, Action::Submit(1, vec![command(a)]), false);
        assert_eq!(
            boot(&inner.table, id).last().unwrap()["create"]["build"]["instances"],
            av
        );
        let (cid, opts) = inner.armed.take().unwrap();
        inner.recording = Some(ActiveCapture::new(cid, opts));
        handle_trace_action(
            &mut inner,
            Action::Submit(2, vec![command(b), command(c)]),
            true,
        );
        let events = &inner.recording.as_ref().unwrap().events;
        let rows: Vec<Value> = events
            .iter()
            .filter_map(|record| match record {
                RecordedEventItem::Regular(v) if v["kind"] == "buildAccelerationStructures" => {
                    Some(v["tlas"][0]["instances"].clone())
                }
                _ => None,
            })
            .collect();
        assert_eq!(rows, vec![bv, cv.clone()]);
        assert_eq!(
            boot(&inner.table, id).last().unwrap()["create"]["build"]["instances"],
            cv
        );
    }

    #[test]
    fn retirement_during_capture_keeps_only_the_version_needed_by_the_build() {
        let (mut table, id, old, _) = setup();
        let original = pkg(vec![row(11, 12), row(11, 13)]);
        check(&mut table, id, &original);
        let before = boot(&table, id);
        table.mark_dropped(
            ResourceNamespace::Blas,
            NonZeroUsize::new(11).unwrap(),
            true,
        );
        let new = table.insert_resource(
            ResourceNamespace::Blas,
            NonZeroUsize::new(11).unwrap(),
            "blas:replacement".into(),
            json!({"kind":"createBlas"}),
            vec![],
            true,
            None,
            None,
            None,
            None,
        );
        assert_eq!(before, boot(&table, id));
        table.finish_capture_cleanup();
        assert_eq!(before, boot(&table, id));
        assert!(table.entries.contains_key(&old));
        assert_eq!(
            Some(new),
            table.lookup_entry_id(ResourceNamespace::Blas, NonZeroUsize::new(11).unwrap())
        );
        check(&mut table, id, &original);
        assert!(!table.entries.contains_key(&old));
        assert_eq!(table.entries[&new].dependents, 1);
        table.mark_dropped(ResourceNamespace::Tlas, NonZeroUsize::new(1).unwrap(), true);
        table.finish_capture_cleanup();
        assert!(!table.entries.contains_key(&id));
        assert_eq!(table.entries[&new].dependents, 0);
    }

    #[test]
    fn rebuilding_missing_acceleration_structure_does_not_pin_dependencies() {
        let (mut table, id, a, _) = setup();
        check(&mut table, id, &pkg(vec![row(11, 2)]));
        let recipe = table.entries[&id].last_as_build.clone().unwrap();
        table.mark_dropped(
            ResourceNamespace::Tlas,
            NonZeroUsize::new(1).unwrap(),
            false,
        );
        table.update_as_build(id, recipe);
        assert_eq!(table.entries[&a].dependents, 0);
    }
}
