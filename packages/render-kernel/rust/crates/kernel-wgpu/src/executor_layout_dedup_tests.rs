use super::*;
use crate::types::{
    NativeBufferDesc, NativeMaterialDesc, NativeMeshDesc, NativeMeshVertexStreamDesc,
    NativeShaderProgramDesc, NativeVertexAttribute, NativeVertexBufferLayout,
};
use forgeax_render_kernel_core::pso::{
    PsoKey, PsoStatus, PsoTable, LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_FORWARD_OPAQUE,
    RENDER_STATE_FRONT_FACE_CW,
};

#[test]
fn split_layout_interning_shares_id_across_offsets_and_separates_distinct_layouts() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let make_vb = |exec: &WgpuKernelExecutor, size: u64, label: &str| {
        exec.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        })
    };
    exec.register_mesh_buffers(10, make_vb(&exec, 256, "m10.vb"), None);
    exec.register_mesh_buffers(11, make_vb(&exec, 512, "m11.vb"), None);
    exec.register_mesh_buffers(12, make_vb(&exec, 256, "m12.vb"), None);

    let streams_a = vec![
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
    // Same layout signature as `streams_a`, but completely different byte offsets and sizes.
    let streams_b = vec![
        NativeMeshVertexStreamDesc {
            offset: 16,
            size: 144,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 0,
            }],
        },
        NativeMeshVertexStreamDesc {
            offset: 192,
            size: 144,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 1,
            }],
        },
    ];
    // Distinct layout: stream 1 stride is 16 bytes with float32x4.
    let streams_c = vec![
        streams_a[0].clone(),
        NativeMeshVertexStreamDesc {
            offset: 48,
            size: 48,
            array_stride: 16,
            attributes: vec![NativeVertexAttribute {
                format: "float32x4".to_owned(),
                offset: 0,
                shader_location: 1,
            }],
        },
    ];

    exec.set_mesh_vertex_streams(10, streams_a);
    exec.set_mesh_vertex_streams(11, streams_b);
    exec.set_mesh_vertex_streams(12, streams_c);

    let m10 = exec.meshes.get(&10).expect("mesh 10");
    let m11 = exec.meshes.get(&11).expect("mesh 11");
    let m12 = exec.meshes.get(&12).expect("mesh 12");
    assert_ne!(m10.split_layout_id, 0);
    assert_eq!(
        m10.split_layout_id, m11.split_layout_id,
        "meshes with identical stream layout but distinct offsets/sizes must share split_layout_id"
    );
    assert_ne!(
        m10.split_layout_id, m12.split_layout_id,
        "meshes with distinct stream stride/format must get distinct split_layout_id"
    );
    assert_eq!(m10.split_stream_ranges, vec![(0, 36), (36, 36)]);
    assert_eq!(m11.split_stream_ranges, vec![(16, 144), (192, 144)]);

    // Clearing streams resets split_layout_id to 0 and drops ranges.
    exec.set_mesh_vertex_streams(10, Vec::new());
    let m10_cleared = exec.meshes.get(&10).expect("mesh 10 cleared");
    assert_eq!(m10_cleared.split_layout_id, 0);
    assert!(m10_cleared.split_stream_ranges.is_empty());
}

#[test]
fn mesh_reupload_maintains_split_layout_and_clears_stale_streams() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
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
            size: 36,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 1,
            }],
        },
    ];
    let vb_bytes = [0u8; 72];
    let desc_split = NativeMeshDesc {
        vertex_layout_id: 1,
        vertex_count: 3,
        index_count: 0,
        is_uint32_index: false,
        topology: 0,
        submeshes: Vec::new(),
        vertex_streams: streams.clone(),
        label: Some("test.split.create".to_owned()),
        ..Default::default()
    };
    exec.create_mesh(20, &desc_split, &vb_bytes, None);
    let m20 = exec.meshes.get(&20).expect("mesh 20 after create_mesh");
    assert_ne!(
        m20.split_layout_id, 0,
        "create_mesh with vertex_streams must eagerly intern split_layout_id"
    );
    assert_eq!(m20.split_stream_ranges, vec![(0, 36), (36, 36)]);
    assert!(exec.meshes.vertex_streams.contains_key(&20));

    // Re-uploading the same mesh ID without vertex_streams via create_mesh must clear stale streams.
    let desc_interleaved = NativeMeshDesc {
        vertex_layout_id: 1,
        vertex_count: 3,
        index_count: 0,
        is_uint32_index: false,
        topology: 0,
        submeshes: Vec::new(),
        vertex_streams: Vec::new(),
        label: Some("test.interleaved.recreate".to_owned()),
        ..Default::default()
    };
    exec.create_mesh(20, &desc_interleaved, &vb_bytes, None);
    let m20_interleaved = exec.meshes.get(&20).expect("mesh 20 recreated");
    assert_eq!(m20_interleaved.split_layout_id, 0);
    assert!(m20_interleaved.split_stream_ranges.is_empty());
    assert!(
        !exec.meshes.vertex_streams.contains_key(&20),
        "create_mesh without vertex_streams must remove stale vertex_streams entry"
    );

    // Re-registering via register_mesh_buffers must also clear stale vertex_streams.
    exec.set_mesh_vertex_streams(20, streams);
    assert!(exec.meshes.vertex_streams.contains_key(&20));
    let fresh_vb = exec.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test.reregister.vb"),
        size: 72,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    exec.register_mesh_buffers(20, fresh_vb, None);
    let m20_rereg = exec.meshes.get(&20).expect("mesh 20 re-registered");
    assert_eq!(m20_rereg.split_layout_id, 0);
    assert!(m20_rereg.split_stream_ranges.is_empty());
    assert!(
        !exec.meshes.vertex_streams.contains_key(&20),
        "register_mesh_buffers must remove stale vertex_streams entry"
    );
}

#[test]
fn recover_device_resets_split_layout_intern_and_prewarm_scratch() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let vb = exec.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test.recover.vb"),
        size: 72,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    exec.register_mesh_buffers(30, vb, None);
    exec.set_mesh_vertex_streams(
        30,
        vec![NativeMeshVertexStreamDesc {
            offset: 0,
            size: 36,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 0,
            }],
        }],
    );
    exec.prewarm_scratch
        .seen_split_pass_keys
        .insert(([1, 2, 3, 4], 1), true);
    exec.prewarm_scratch
        .seen_render_pass_keys
        .insert(([1, 2, 3, 4], 1));
    assert!(!exec.split_layout_intern.is_empty());
    assert!(exec.next_split_layout_id > 1);

    exec.recover_device().expect("recover device");
    assert!(exec.split_layout_intern.is_empty());
    assert_eq!(exec.next_split_layout_id, 1);
    assert!(exec.prewarm_scratch.seen_split_pass_keys.is_empty());
    assert!(exec.prewarm_scratch.seen_render_pass_keys.is_empty());
}

#[test]
fn split_layout_fast_path_reuses_pso_across_meshes_and_handles_new_shader_and_mirrored_cull() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };

    const SPLIT_COLOR_WGSL: &str = r#"
struct VsIn {
    @location(0) pos: vec3<f32>,
    @location(1) col: vec3<f32>,
};
struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) col: vec3<f32>,
};
@vertex fn vs_main(v: VsIn) -> VsOut {
    var out: VsOut;
    out.pos = vec4<f32>(v.pos, 1.0);
    out.col = v.col;
    return out;
}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return vec4<f32>(in.col, 1.0);
}
"#;
    const SPLIT_TINT_WGSL: &str = r#"
struct VsIn {
    @location(0) pos: vec3<f32>,
    @location(1) col: vec3<f32>,
};
struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) col: vec3<f32>,
};
@vertex fn vs_main(v: VsIn) -> VsOut {
    var out: VsOut;
    out.pos = vec4<f32>(v.pos, 1.0);
    out.col = vec3<f32>(1.0, v.col.y, v.col.z);
    return out;
}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return vec4<f32>(in.col, 1.0);
}
"#;

    let mk_shader = |code: &str, label: &str| NativeShaderProgramDesc {
        code: code.to_owned(),
        vertex_entry_point: Some("vs_main".to_owned()),
        fragment_entry_point: Some("fs_main".to_owned()),
        layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
        vertex_buffer_layouts: vec![NativeVertexBufferLayout {
            array_stride: 24,
            step_mode: None,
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
        cull_mode: Some("back".to_owned()),
        front_face: None,
        primitive_topology: Some("triangle-list".to_owned()),
        label: Some(label.to_owned()),
        ..Default::default()
    };
    exec.register_shader_program(401, mk_shader(SPLIT_COLOR_WGSL, "test.layout.s1"))
        .expect("register shader 401");
    exec.register_shader_program(402, mk_shader(SPLIT_TINT_WGSL, "test.layout.s2"))
        .expect("register shader 402");

    let mk_mat = |sid: u32| NativeMaterialDesc {
        shader_program_id: sid,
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
    exec.create_material(401, &mk_mat(401), &[0u8; 16]);
    exec.create_material(402, &mk_mat(402), &[0u8; 16]);

    let f32s_to_bytes = |vals: &[f32]| -> Vec<u8> {
        let mut out = Vec::with_capacity(vals.len() * 4);
        for &v in vals {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    };
    let make_vb = |exec: &WgpuKernelExecutor, bytes: &[u8], label: &str| {
        let buf = exec.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: bytes.len().max(4) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        exec.queue.write_buffer(&buf, 0, bytes);
        buf
    };

    // Mesh 501 (left half, CCW, green): stream0 at offset 0 (36B), stream1 at offset 36 (36B).
    let left_green: [f32; 18] = [
        -1.0, -1.0, 0.0, 0.0, -1.0, 0.0, -1.0, 1.0, 0.0, // positions (CCW)
        0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, // green colors
    ];
    let vb501 = make_vb(&exec, &f32s_to_bytes(&left_green), "layout.vb501");
    exec.register_mesh_buffers(501, vb501, None);
    exec.set_mesh_vertex_streams(
        501,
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
        ],
    );

    // Mesh 502 (right half, CCW, blue): SAME split_layout_id as 501, different non-zero offsets.
    let mut right_blue_bytes = vec![0u8; 16]; // 16-byte leading pad
    let right_pos: [f32; 9] = [0.0, -1.0, 0.0, 1.0, -1.0, 0.0, 1.0, 1.0, 0.0];
    right_blue_bytes.extend_from_slice(&f32s_to_bytes(&right_pos));
    right_blue_bytes.extend_from_slice(&[0u8; 28]); // padding between streams
    let right_col: [f32; 9] = [0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0];
    right_blue_bytes.extend_from_slice(&f32s_to_bytes(&right_col));
    let vb502 = make_vb(&exec, &right_blue_bytes, "layout.vb502");
    exec.register_mesh_buffers(502, vb502, None);
    exec.set_mesh_vertex_streams(
        502,
        vec![
            NativeMeshVertexStreamDesc {
                offset: 16,
                size: 36,
                array_stride: 12,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x3".to_owned(),
                    offset: 0,
                    shader_location: 0,
                }],
            },
            NativeMeshVertexStreamDesc {
                offset: 80,
                size: 36,
                array_stride: 12,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x3".to_owned(),
                    offset: 0,
                    shader_location: 1,
                }],
            },
        ],
    );

    // Mesh 503 (full screen, CW wound, red): same split_layout_id, only visible when FRONT_FACE_CW is active.
    let cw_red: [f32; 18] = [
        -1.0, -1.0, 0.0, -1.0, 3.0, 0.0, 3.0, -1.0, 0.0, // CW winding
        1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, // red
    ];
    let vb503 = make_vb(&exec, &f32s_to_bytes(&cw_red), "layout.vb503");
    exec.register_mesh_buffers(503, vb503, None);
    exec.set_mesh_vertex_streams(503, exec.meshes.vertex_streams.get(&501).cloned().unwrap());
    assert_eq!(
        exec.meshes.get(&501).unwrap().split_layout_id,
        exec.meshes.get(&502).unwrap().split_layout_id
    );

    // Mesh 504 (interleaved non-split fallback, right-half cyan).
    let interleaved_cyan: [f32; 18] = [
        0.0, -1.0, 0.0, 0.0, 1.0, 1.0, 1.0, -1.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 1.0, 1.0,
    ];
    let vb504 = make_vb(&exec, &f32s_to_bytes(&interleaved_cyan), "layout.vb504");
    exec.register_mesh_buffers(504, vb504, None);

    let mut pso_table = PsoTable::default();
    let k401 = PsoKey::pack(
        401,
        0,
        1,
        PASS_TAG_FORWARD_OPAQUE,
        LAYOUT_FAMILY_SCENE_4BGL,
        0,
        0,
    );
    let slot401 = pso_table.get_or_admit(k401, PsoStatus::Ready).slot_id;
    let k401_cw = PsoKey::pack(
        401,
        0,
        1,
        PASS_TAG_FORWARD_OPAQUE,
        LAYOUT_FAMILY_SCENE_4BGL,
        RENDER_STATE_FRONT_FACE_CW,
        0,
    );
    let slot401_cw = pso_table.get_or_admit(k401_cw, PsoStatus::Ready).slot_id;
    let k402 = PsoKey::pack(
        402,
        0,
        1,
        PASS_TAG_FORWARD_OPAQUE,
        LAYOUT_FAMILY_SCENE_4BGL,
        0,
        0,
    );
    let slot402 = pso_table.get_or_admit(k402, PsoStatus::Ready).slot_id;

    let build_stream = |draws: &[(PsoKey, u32, u32, u32)]| -> Vec<u32> {
        let mut cmds = Vec::new();
        let usage = (wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC).bits();
        cmds.push((7u32 << 16) | (PHYS_ENSURE_POOL_TEX as u32));
        cmds.push(71); // pool slot 71
        cmds.push((1u32 << 8) | 1u32); // rgba8unorm, 1 sample
        cmds.push(8);
        cmds.push(8);
        cmds.push((1u32 << 16) | 1u32);
        cmds.push(usage);

        cmds.push((11u32 << 16) | (PHYS_BEGIN_RENDER_PASS as u32));
        cmds.push(1);
        cmds.push(1);
        cmds.push(TEMP_TEXTURE_TAG_BIT | 71);
        cmds.push(0);
        cmds.push(0);
        cmds.push(0); // clear + store
        cmds.push(0f32.to_bits());
        cmds.push(0f32.to_bits());
        cmds.push(0f32.to_bits());
        cmds.push(1f32.to_bits());

        let mut last_pso: Option<PsoKey> = None;
        for &(key, slot, mat_id, mesh_id) in draws {
            if last_pso != Some(key) {
                let w = key.to_u32x4();
                cmds.push((6u32 << 16) | (PHYS_SET_PSO as u32));
                cmds.extend_from_slice(&w);
                cmds.push(slot);
                cmds.push((3u32 << 16) | (PHYS_SET_BIND_GROUP as u32));
                cmds.push(BGL_SLOT_MATERIAL);
                cmds.push(mat_id);
                last_pso = Some(key);
            }
            cmds.push((4u32 << 16) | (PHYS_SET_VB as u32));
            cmds.push(0);
            cmds.push(mesh_id);
            cmds.push(0);
            cmds.push((5u32 << 16) | (PHYS_DRAW as u32));
            cmds.push(3);
            cmds.push(1);
            cmds.push(0);
            cmds.push(0);
        }

        cmds.push((1u32 << 16) | (PHYS_END_RENDER_PASS as u32));
        cmds
    };

    // Frame 1: draw mesh 501 (left green) and mesh 502 (right blue) under the same PSO.
    let s1 = build_stream(&[(k401, slot401, 401, 501), (k401, slot401, 401, 502)]);
    let scope1 = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.execute_physical_stream(&s1, &[])
        .expect("frame 1 execute");
    assert!(pollster::block_on(scope1.pop()).is_none());
    assert_eq!(
        exec.compiled_psos_this_frame, 1,
        "two split meshes sharing split_layout_id must compile exactly 1 split PSO"
    );
    let (_, _, px1) = exec.readback_pool_texture(71).expect("readback frame 1");
    let left_px = (6 * 8 + 1) * 4;
    let right_px = (6 * 8 + 6) * 4;
    assert!(
        px1[left_px] < 8 && px1[left_px + 1] > 240 && px1[left_px + 2] < 8,
        "expected green on left from mesh 501, got {:?}",
        &px1[left_px..left_px + 4]
    );
    assert!(
        px1[right_px] < 8 && px1[right_px + 1] < 8 && px1[right_px + 2] > 240,
        "expected blue on right from mesh 502 (offset streams), got {:?}",
        &px1[right_px..right_px + 4]
    );

    // Frame 2: steady repeat compiles 0 new PSOs and reuses `prewarm_scratch` capacity.
    let cap_before = exec.prewarm_scratch.seen_split_pass_keys.capacity();
    assert!(cap_before > 0);
    exec.execute_physical_stream(&s1, &[])
        .expect("frame 2 steady execute");
    assert_eq!(exec.compiled_psos_this_frame, 0);
    assert!(exec.prewarm_scratch.seen_split_pass_keys.capacity() >= cap_before);

    // Frame 3: newly-visible mirrored CW cull variant must compile its split PSO and draw red.
    let s3 = build_stream(&[(k401_cw, slot401_cw, 401, 503)]);
    let scope3 = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.execute_physical_stream(&s3, &[])
        .expect("frame 3 mirrored CW execute");
    assert!(pollster::block_on(scope3.pop()).is_none());
    assert_eq!(exec.compiled_psos_this_frame, 1);
    let (_, _, px3) = exec.readback_pool_texture(71).expect("readback frame 3");
    let center = (4 * 8 + 4) * 4;
    assert!(
        px3[center] > 240 && px3[center + 1] < 8 && px3[center + 2] < 8,
        "expected red from mirrored CW split PSO, got {:?}",
        &px3[center..center + 4]
    );

    // Frame 4: newly-visible shader 402 + interleaved fallback mesh 504 in same pass.
    let s4 = build_stream(&[(k402, slot402, 402, 501), (k401, slot401, 401, 504)]);
    let scope4 = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.execute_physical_stream(&s4, &[])
        .expect("frame 4 new shader + non-split fallback");
    assert!(pollster::block_on(scope4.pop()).is_none());
    assert_eq!(
        exec.compiled_psos_this_frame, 2,
        "expected 1 new split PSO for shader 402 + 1 base interleaved PSO for mesh 504"
    );
    let (_, _, px4) = exec.readback_pool_texture(71).expect("readback frame 4");
    assert!(
        px4[left_px] > 240 && px4[left_px + 1] > 240 && px4[left_px + 2] < 8,
        "expected yellow on left from newly-visible split shader 402, got {:?}",
        &px4[left_px..left_px + 4]
    );
    assert!(
        px4[right_px] < 8 && px4[right_px + 1] > 240 && px4[right_px + 2] > 240,
        "expected cyan on right from interleaved fallback mesh 504, got {:?}",
        &px4[right_px..right_px + 4]
    );
}

#[test]
fn pass_state_dedup_elides_redundant_vb_ib_and_group3_binds_and_rebinds_on_change() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    const DEDUP_WGSL: &str = r#"
struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) col: vec3<f32>,
};
@vertex
fn vs_main(@location(0) pos: vec3<f32>, @location(1) col: vec3<f32>) -> VsOut {
    var o: VsOut;
    o.pos = vec4<f32>(pos, 1.0);
    o.col = col;
    return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return vec4<f32>(in.col, 1.0);
}
"#;
    exec.register_shader_program(
        601,
        NativeShaderProgramDesc {
            code: DEDUP_WGSL.to_owned(),
            vertex_entry_point: Some("vs_main".to_owned()),
            fragment_entry_point: Some("fs_main".to_owned()),
            layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
            vertex_buffer_layouts: vec![NativeVertexBufferLayout {
                array_stride: 24,
                step_mode: None,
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
            cull_mode: Some("none".to_owned()),
            primitive_topology: Some("triangle-list".to_owned()),
            label: Some("test.pass_dedup".to_owned()),
            ..Default::default()
        },
    )
    .expect("register dedup shader");
    exec.create_material(
        601,
        &NativeMaterialDesc {
            shader_program_id: 601,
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
        },
        &[0u8; 16],
    );

    let f32s_to_bytes = |vals: &[f32]| -> Vec<u8> {
        let mut out = Vec::with_capacity(vals.len() * 4);
        for &v in vals {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    };
    let u16s_to_bytes = |vals: &[u16]| -> Vec<u8> {
        let mut out = Vec::with_capacity(vals.len() * 2);
        for &v in vals {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    };
    let make_buf = |exec: &WgpuKernelExecutor, bytes: &[u8], usage: wgpu::BufferUsages, label| {
        let buf = exec.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: bytes.len().max(4) as u64,
            usage: usage | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        exec.queue.write_buffer(&buf, 0, bytes);
        buf
    };

    // Split mesh 610 (left green triangle, indexed u16)
    let left_split: [f32; 18] = [
        -1.0, -1.0, 0.0, 0.0, -1.0, 0.0, -1.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0,
        0.0,
    ];
    let vb610 = make_buf(
        &exec,
        &f32s_to_bytes(&left_split),
        wgpu::BufferUsages::VERTEX,
        "dedup.vb610",
    );
    let ib610 = make_buf(
        &exec,
        &u16s_to_bytes(&[0, 1, 2, 0]),
        wgpu::BufferUsages::INDEX,
        "dedup.ib610",
    );
    exec.register_mesh_buffers(610, vb610, Some(ib610));
    exec.set_mesh_vertex_streams(
        610,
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
        ],
    );

    // Non-split interleaved mesh 611 (right blue triangle, indexed u16)
    let right_interleaved: [f32; 18] = [
        0.0, -1.0, 0.0, 0.0, 0.0, 1.0, 1.0, -1.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 1.0,
    ];
    let vb611 = make_buf(
        &exec,
        &f32s_to_bytes(&right_interleaved),
        wgpu::BufferUsages::VERTEX,
        "dedup.vb611",
    );
    let ib611 = make_buf(
        &exec,
        &u16s_to_bytes(&[0, 1, 2, 0]),
        wgpu::BufferUsages::INDEX,
        "dedup.ib611",
    );
    exec.register_mesh_buffers(611, vb611, Some(ib611));

    let mut pso_table = PsoTable::default();
    let key = PsoKey::pack(
        601,
        0,
        1,
        PASS_TAG_FORWARD_OPAQUE,
        LAYOUT_FAMILY_SCENE_4BGL,
        0,
        0,
    );
    let slot = pso_table.get_or_admit(key, PsoStatus::Ready).slot_id;
    let w = key.to_u32x4();

    let mut cmds = Vec::new();
    let usage = (wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC).bits();
    cmds.push((7u32 << 16) | (PHYS_ENSURE_POOL_TEX as u32));
    cmds.push(72);
    cmds.push((1u32 << 8) | 1u32);
    cmds.push(8);
    cmds.push(8);
    cmds.push((1u32 << 16) | 1u32);
    cmds.push(usage);

    cmds.push((11u32 << 16) | (PHYS_BEGIN_RENDER_PASS as u32));
    cmds.push(1);
    cmds.push(1);
    cmds.push(TEMP_TEXTURE_TAG_BIT | 72);
    cmds.push(0);
    cmds.push(0);
    cmds.push(0);
    cmds.push(0f32.to_bits());
    cmds.push(0f32.to_bits());
    cmds.push(0f32.to_bits());
    cmds.push(1f32.to_bits());

    cmds.push((6u32 << 16) | (PHYS_SET_PSO as u32));
    cmds.extend_from_slice(&w);
    cmds.push(slot);
    cmds.push((3u32 << 16) | (PHYS_SET_BIND_GROUP as u32));
    cmds.push(BGL_SLOT_MATERIAL);
    cmds.push(601);

    // Emit 3 redundant group-3 binds (same rows_source=0) -> only initial 1 bind should execute.
    for _ in 0..3 {
        cmds.push((3u32 << 16) | (PHYS_SET_BIND_GROUP as u32));
        cmds.push(BGL_SLOT_INSTANCES);
        cmds.push(0);
        cmds.push((2u32 << 16) | (PHYS_SET_ROWS_SOURCE as u32));
        cmds.push(0);
    }

    // 3 draws on split mesh 610 with repeated PHYS_SET_VB + PHYS_SET_IB:
    // split mesh 610 has 2 streams -> must bind 2 VB slots ONCE and 1 IB ONCE.
    for _ in 0..3 {
        cmds.push((4u32 << 16) | (PHYS_SET_VB as u32));
        cmds.push(0);
        cmds.push(610);
        cmds.push(0);
        cmds.push((4u32 << 16) | (PHYS_SET_IB as u32));
        cmds.push(610);
        cmds.push(0);
        cmds.push(0);
        cmds.push((6u32 << 16) | (PHYS_DRAW_INDEXED as u32));
        cmds.push(3);
        cmds.push(1);
        cmds.push(0);
        cmds.push(0);
        cmds.push(0);
    }

    // 3 draws on non-split mesh 611 with repeated PHYS_SET_VB + PHYS_SET_IB:
    // must rebind VB ONCE (total VB = 2 + 1 = 3) and IB ONCE (total IB = 1 + 1 = 2).
    for _ in 0..3 {
        cmds.push((4u32 << 16) | (PHYS_SET_VB as u32));
        cmds.push(0);
        cmds.push(611);
        cmds.push(0);
        cmds.push((4u32 << 16) | (PHYS_SET_IB as u32));
        cmds.push(611);
        cmds.push(0);
        cmds.push(0);
        cmds.push((6u32 << 16) | (PHYS_DRAW_INDEXED as u32));
        cmds.push(3);
        cmds.push(1);
        cmds.push(0);
        cmds.push(0);
        cmds.push(0);
    }

    // Switch rows_source 0 -> 1 -> 1 (dedup!) -> 0: adds exactly 2 group-3 binds (total g3 = 3).
    cmds.push((2u32 << 16) | (PHYS_SET_ROWS_SOURCE as u32));
    cmds.push(1);
    cmds.push((2u32 << 16) | (PHYS_SET_ROWS_SOURCE as u32));
    cmds.push(1);
    cmds.push((2u32 << 16) | (PHYS_SET_ROWS_SOURCE as u32));
    cmds.push(0);

    cmds.push((1u32 << 16) | (PHYS_END_RENDER_PASS as u32));

    let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.execute_physical_stream(&cmds, &[])
        .expect("pass dedup execute");
    assert!(pollster::block_on(scope.pop()).is_none());

    let (vb_binds, ib_binds, g3_binds) = exec.debug_bind_counts.get();
    assert_eq!(
        vb_binds, 3,
        "expected 2 split-stream VB binds for mesh 610 + 1 VB bind for mesh 611 (deduped), got {vb_binds}"
    );
    assert_eq!(
        ib_binds, 2,
        "expected 1 IB bind for mesh 610 + 1 IB bind for mesh 611 (deduped), got {ib_binds}"
    );
    assert_eq!(
        g3_binds, 3,
        "expected 1 initial group-3 bind + 2 distinct rows_source switches (deduped), got {g3_binds}"
    );

    let (_, _, px) = exec.readback_pool_texture(72).expect("readback dedup");
    let left_px = (6 * 8 + 1) * 4;
    let right_px = (6 * 8 + 6) * 4;
    assert!(
        px[left_px] < 8 && px[left_px + 1] > 240 && px[left_px + 2] < 8,
        "expected green on left from split mesh 610, got {:?}",
        &px[left_px..left_px + 4]
    );
    assert!(
        px[right_px] < 8 && px[right_px + 1] < 8 && px[right_px + 2] > 240,
        "expected blue on right from interleaved mesh 611, got {:?}",
        &px[right_px..right_px + 4]
    );
}

#[test]
fn compute_pass_dedups_consecutive_bind_groups_and_rebinds_on_change() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    const COMPUTE_INC_WGSL: &str = r#"
@group(0) @binding(0) var<storage, read_write> s_counter: array<atomic<u32>>;
@compute @workgroup_size(1, 1, 1)
fn cs_inc() {
    atomicAdd(&s_counter[0], 1u);
}
"#;
    exec.register_shader_program(
        620,
        NativeShaderProgramDesc {
            code: COMPUTE_INC_WGSL.to_owned(),
            compute_entry_point: Some("cs_inc".to_owned()),
            layout_family_id: 0,
            label: Some("test.compute_dedup".to_owned()),
            ..Default::default()
        },
    )
    .expect("register compute dedup shader");

    let buf_usage =
        (wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC)
            .bits();
    let zero = [0u8; 4];
    exec.create_buffer(
        621,
        &NativeBufferDesc {
            size: 4,
            usage: buf_usage,
            label: Some("dedup.compute_a".to_owned()),
        },
        Some(&zero),
    );
    exec.create_buffer(
        622,
        &NativeBufferDesc {
            size: 4,
            usage: buf_usage,
            label: Some("dedup.compute_b".to_owned()),
        },
        Some(&zero),
    );

    let mut cmds: Vec<u32> = Vec::new();
    // Binding set 1 -> buffer 621, Binding set 2 -> buffer 622, Binding set 3 -> buffer 621 (same resource!)
    for (set_id, buf_id) in [(1u32, 621u32), (2u32, 622u32), (3u32, 621u32)] {
        cmds.push((6u32 << 16) | (PHYS_DEF_BINDING_SET as u32));
        cmds.push(set_id);
        cmds.push(1);
        cmds.push((BINDING_KIND_BUFFER << 16) | 0);
        cmds.push(buf_id);
        cmds.push(0);
    }

    cmds.push((2u32 << 16) | (PHYS_BEGIN_COMPUTE_PASS as u32));
    cmds.push(0);
    // Sequence: A(1), A(1), A(3 -> hits same cached bg_idx as set 1), B(2), B(2), A(1)
    // Expect 3 physical set_bind_group calls (not 6) and counters A=4, B=2.
    for set_id in [1u32, 1, 3, 2, 2, 1] {
        cmds.push((8u32 << 16) | (PHYS_DISPATCH as u32));
        cmds.push(620);
        cmds.push(set_id);
        cmds.push(0);
        cmds.push(0);
        cmds.push(1);
        cmds.push(1);
        cmds.push(1);
    }
    cmds.push((1u32 << 16) | (PHYS_END_COMPUTE_PASS as u32));

    let scope = exec.device.push_error_scope(wgpu::ErrorFilter::Validation);
    exec.execute_physical_stream(&cmds, &[])
        .expect("compute dedup execute");
    assert!(pollster::block_on(scope.pop()).is_none());

    assert_eq!(
        exec.debug_compute_bg_binds.get(),
        3,
        "expected 3 compute bind-group binds (A -> B -> A), got {}",
        exec.debug_compute_bg_binds.get()
    );

    let read_u32 = |exec: &WgpuKernelExecutor, id: u32| -> u32 {
        let src = exec.buffers.get(&id).expect("buffer");
        let staging = exec.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("dedup.compute_readback"),
            size: 4,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut enc = exec
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        enc.copy_buffer_to_buffer(src, 0, &staging, 0, 4);
        exec.queue.submit(Some(enc.finish()));
        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        exec.poll_device_sync();
        rx.recv().unwrap().unwrap();
        let data = slice.get_mapped_range().expect("mapped range");
        let val = u32::from_le_bytes([data[0], data[1], data[2], data[3]]);
        drop(data);
        staging.unmap();
        val
    };

    assert_eq!(read_u32(&exec, 621), 4, "buffer A should increment 4 times");
    assert_eq!(read_u32(&exec, 622), 2, "buffer B should increment 2 times");
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn spirv_passthrough_requires_standard_4bgl_without_custom_or_explicit_layouts() {
    let mut desc = NativeShaderProgramDesc {
        code: String::new(),
        vertex_entry_point: Some("vs_main".to_owned()),
        fragment_entry_point: Some("fs_main".to_owned()),
        compute_entry_point: None,
        vertex_buffer_layouts: Vec::new(),
        primitive_topology: None,
        cull_mode: None,
        front_face: None,
        depth_format: None,
        depth_stencil: None,
        blend_mode: None,
        blend_state: None,
        alpha_to_coverage: Some(false),
        color_formats: Vec::new(),
        color_targets: Vec::new(),
        no_color_targets: false,
        sample_count: 1,
        label: None,
        layout_family_id: LAYOUT_FAMILY_SCENE_4BGL as u32,
        custom_material_layout: None,
        bind_group_layouts: None,
        max_vertex_stream_count: None,
        vertex_stream_mask: None,
    };
    assert!(SharedShaderCompiler::can_use_scene_4bgl_spirv_passthrough(&desc));

    // Empty explicit bind_group_layouts vec carries no overrides and remains eligible.
    desc.bind_group_layouts = Some(Vec::new());
    assert!(SharedShaderCompiler::can_use_scene_4bgl_spirv_passthrough(&desc));

    // Non-empty explicit bind_group_layouts must fall back to standard WGSL compilation.
    desc.bind_group_layouts = Some(vec![Vec::new()]);
    assert!(!SharedShaderCompiler::can_use_scene_4bgl_spirv_passthrough(&desc));
    desc.bind_group_layouts = None;

    // Custom @group(1) layouts can contain sparse bindings that wgpu-hal compacts.
    desc.custom_material_layout = Some(vec![crate::types::NativeCustomMaterialLayoutEntry {
        binding: 9,
        visibility: "fragment".to_owned(),
        kind: "texture_2d".to_owned(),
    }]);
    assert!(!SharedShaderCompiler::can_use_scene_4bgl_spirv_passthrough(&desc));

    desc.custom_material_layout = None;
    desc.compute_entry_point = Some("cs_main".to_owned());
    assert!(!SharedShaderCompiler::can_use_scene_4bgl_spirv_passthrough(&desc));

    desc.compute_entry_point = None;
    desc.layout_family_id = 0;
    assert!(!SharedShaderCompiler::can_use_scene_4bgl_spirv_passthrough(&desc));
}
