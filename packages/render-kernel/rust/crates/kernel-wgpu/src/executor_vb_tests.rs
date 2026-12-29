use super::*;
use crate::types::{NativeMeshDesc, NativeShaderProgramDesc};

#[test]
fn mesh_storage_bindings_and_five_storage_texture_indirect_compute() {
    use crate::types::{NativeBufferDesc, NativeMaterialDesc, NativeTextureDesc};
    use forgeax_render_kernel_core::planner::{
        PHYS_BEGIN_COMPUTE_PASS, PHYS_DISPATCH_INDIRECT, PHYS_END_COMPUTE_PASS,
    };

    fn u32_bytes(words: &[u32]) -> Vec<u8> {
        let mut out = Vec::with_capacity(words.len() * 4);
        for &w in words {
            out.extend_from_slice(&w.to_le_bytes());
        }
        out
    }

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    if !exec.supports_compute() {
        return;
    }
    let limits = exec.device_limits_vec();
    assert_eq!(limits.len(), 14);
    let max_storage_tex = limits[10];
    assert!(
        max_storage_tex >= 5,
        "expected maxStorageTexturesPerShaderStage >= 5 on headless wgpu adapter, got {max_storage_tex}"
    );

    // 1. Create mesh with VB + IB, verify STORAGE usage & retiring simultaneous bytes on resize.
    let v0: [u32; 4] = [10, 20, 30, 40];
    let i0: [u32; 3] = [2, 1, 0];
    exec.create_mesh(
        42,
        &NativeMeshDesc {
            vertex_layout_id: 1,
            vertex_count: 1,
            index_count: 3,
            is_uint32_index: true,
            topology: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            label: Some("vb.mesh".to_owned()),
            ..Default::default()
        },
        &u32_bytes(&v0),
        Some(&u32_bytes(&i0)),
    );
    let mesh = exec.meshes.get(&42).expect("mesh 42");
    assert!(mesh.vb.usage().contains(wgpu::BufferUsages::STORAGE));
    assert!(
        mesh.ib
            .as_ref()
            .unwrap()
            .usage()
            .contains(wgpu::BufferUsages::STORAGE)
    );

    exec.begin_frame_batch();
    let v1: [u32; 16] = [111, 222, 333, 444, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    exec.update_mesh_vertices(42, &u32_bytes(&v1))
        .expect("resize vb");
    assert!(
        exec.peak_mesh_retiring_bytes() >= 16 + 64,
        "simultaneous retiring old+new VB bytes must be tracked"
    );
    assert!(
        exec.gpu_memory_bytes() >= 16 + 64,
        "gpu_memory_bytes must include in-flight deferred_destroy_buffers"
    );
    exec.end_frame_batch();

    // Non-indexed mesh (mesh 43) must fall back cleanly to default_storage_buffer for BINDING_KIND_MESH_IB.
    exec.create_mesh(
        43,
        &NativeMeshDesc {
            vertex_layout_id: 1,
            vertex_count: 1,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            label: Some("vb.nonindexed".to_owned()),
            ..Default::default()
        },
        &u32_bytes(&v1),
        None,
    );

    // Material with UBO + default fallback slot 1 texture.
    let mat_params: [u32; 4] = [77, 88, 99, 1];
    exec.create_material(
        9,
        &NativeMaterialDesc {
            shader_program_id: 0,
            layout_family_id: 0,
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
            label: Some("vb.mat".to_owned()),
        },
        &u32_bytes(&mat_params),
    );

    // Indirect args buffer with two 16-byte records: slot 0 = (0,1,1,0), slot 1 @ 16B = (1,1,1,0).
    let args_words: [u32; 8] = [0, 1, 1, 0, 1, 1, 1, 0];
    exec.create_buffer(
        50,
        &NativeBufferDesc {
            label: Some("vb.args".to_owned()),
            size: 32,
            usage: 0x0080 | 0x0100 | 0x0008, // STORAGE | INDIRECT | COPY_DST
        },
        Some(&u32_bytes(&args_words)),
    );

    // 5 write-only storage textures: 1x rgba16float (code 20) + 4x r32uint (code 40).
    exec.create_texture(
        100,
        &NativeTextureDesc {
            width: 4,
            height: 4,
            format_code: 5, // Rgba16Float
            usage: 0x04 | 0x08 | 0x01,
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            ..Default::default()
        },
        None,
    );
    for id in 101..=104 {
        exec.create_texture(
            id,
            &NativeTextureDesc {
                width: 4,
                height: 4,
                format_code: 40, // R32Uint
                usage: 0x04 | 0x08 | 0x01,
                mip_level_count: 1,
                array_layer_count: 1,
                sample_count: 1,
                ..Default::default()
            },
            None,
        );
    }

    let cs = r#"
struct MatParams { data: vec4<u32>, };
@group(0) @binding(0) var<storage, read> s_vb: array<u32>;
@group(0) @binding(1) var<storage, read> s_ib: array<u32>;
@group(0) @binding(2) var<uniform> u_mat: MatParams;
@group(0) @binding(3) var t_mat_albedo: texture_2d<f32>;
@group(0) @binding(4) var out_hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var out_a: texture_storage_2d<r32uint, write>;
@group(0) @binding(6) var out_b: texture_storage_2d<r32uint, write>;
@group(0) @binding(7) var out_c: texture_storage_2d<r32uint, write>;
@group(0) @binding(8) var out_d: texture_storage_2d<r32uint, write>;

@compute @workgroup_size(1)
fn cs_main() {
  let c = textureLoad(t_mat_albedo, vec2<i32>(0, 0), 0);
  textureStore(out_hdr, vec2<i32>(0, 0), vec4<f32>(c.r, 0.5, 0.25, 1.0));
  textureStore(out_a, vec2<i32>(0, 0), vec4<u32>(s_vb[0], 0u, 0u, 0u));
  textureStore(out_b, vec2<i32>(0, 0), vec4<u32>(s_ib[0], 0u, 0u, 0u));
  textureStore(out_c, vec2<i32>(0, 0), vec4<u32>(u_mat.data.x, 0u, 0u, 0u));
  textureStore(out_d, vec2<i32>(0, 0), vec4<u32>(u_mat.data.y + u_mat.data.z, 0u, 0u, 0u));
}
"#;
    exec.register_shader_program(
        300,
        NativeShaderProgramDesc {
            label: Some("vb.shade5.test".to_owned()),
            code: cs.to_owned(),
            compute_entry_point: Some("cs_main".to_owned()),
            ..Default::default()
        },
    )
    .expect("register 5-storage-texture compute shader");

    let mut cmds = Vec::new();
    let entries: &[(u32, u32, u32, u32)] = &[
        (0, BINDING_KIND_MESH_VB, 42, 0),
        (1, BINDING_KIND_MESH_IB, 42, 0),
        (2, BINDING_KIND_MATERIAL_SLOT, 9, 0),
        (3, BINDING_KIND_MATERIAL_SLOT, 9, 1),
        (4, BINDING_KIND_TEXTURE, 100, 0),
        (5, BINDING_KIND_TEXTURE, 101, 0),
        (6, BINDING_KIND_TEXTURE, 102, 0),
        (7, BINDING_KIND_TEXTURE, 103, 0),
        (8, BINDING_KIND_TEXTURE, 104, 0),
    ];
    let def_len = 3 + entries.len() * 3;
    cmds.push(((def_len as u32) << 16) | (PHYS_DEF_BINDING_SET as u32));
    cmds.push(1);
    cmds.push(entries.len() as u32);
    for &(slot, kind, handle, off) in entries {
        cmds.push((kind << 16) | slot);
        cmds.push(handle);
        cmds.push(off);
    }
    cmds.push((2u32 << 16) | (PHYS_BEGIN_COMPUTE_PASS as u32));
    cmds.push(0);
    cmds.push((5u32 << 16) | (PHYS_DISPATCH_INDIRECT as u32));
    cmds.push(300);
    cmds.push(1);
    cmds.push(50);
    cmds.push(16);
    cmds.push((1u32 << 16) | (PHYS_END_COMPUTE_PASS as u32));

    for (idx, tex_id) in (101u32..=104u32).enumerate() {
        cmds.push((4u32 << 16) | (PHYS_REQUEST_READBACK as u32));
        cmds.push(tex_id);
        cmds.push(800 + idx as u32);
        cmds.push(0);
    }

    let executed = exec
        .execute_physical_stream(&cmds, &[])
        .expect("execute 5-storage-texture indirect dispatch");
    assert_eq!(executed, 1);

    let rb_a = exec.readback_ticket(800).expect("read out_a");
    let rb_b = exec.readback_ticket(801).expect("read out_b");
    let rb_c = exec.readback_ticket(802).expect("read out_c");
    let rb_d = exec.readback_ticket(803).expect("read out_d");
    assert_eq!(u32::from_le_bytes(rb_a.3[0..4].try_into().unwrap()), 111);
    assert_eq!(u32::from_le_bytes(rb_b.3[0..4].try_into().unwrap()), 2);
    assert_eq!(u32::from_le_bytes(rb_c.3[0..4].try_into().unwrap()), 77);
    assert_eq!(u32::from_le_bytes(rb_d.3[0..4].try_into().unwrap()), 88 + 99);

    assert!(exec.gpu_resource_counts().frame_bg_cache_len >= 1);
    exec.destroy_material(9);
    assert_eq!(exec.gpu_resource_counts().frame_bg_cache_len, 0);
}

#[test]
fn group3_custom_instance_row_bind_and_paired_indirect_draws() {
    use crate::types::{NativeBufferDesc, NativeColorTargetDesc, NativeMaterialDesc, NativeTextureDesc};
    use forgeax_render_kernel_core::planner::{
        PHYS_BEGIN_RENDER_PASS, PHYS_DEF_BINDING_SET, PHYS_DRAW_INDIRECT, PHYS_END_RENDER_PASS,
        PHYS_REQUEST_READBACK, PHYS_SET_BIND_GROUP, PHYS_SET_IB, PHYS_SET_PSO, PHYS_SET_VB,
    };
    use forgeax_render_kernel_core::pso::{
        BGL_SLOT_INSTANCES, BGL_SLOT_MATERIAL, LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
        LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_FORWARD_OPAQUE, PsoKey,
    };

    fn cmd_hdr(op: u16, len: u32) -> u32 {
        (len << 16) | (op as u32)
    }

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };

    const OUT_TEX_ID: u32 = 500;
    exec.create_texture(
        OUT_TEX_ID,
        &NativeTextureDesc {
            label: Some("test.cluster-lod.out".to_owned()),
            width: 4,
            height: 4,
            format_code: 0, // Rgba8Unorm
            usage: (wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::TEXTURE_BINDING)
                .bits(),
            mip_level_count: 1,
            array_layer_count: 1,
            sample_count: 1,
            ..Default::default()
        },
        None,
    );

    const WGSL_G3: &str = r#"
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) @interpolate(flat) row: u32,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) inst: u32) -> VsOut {
    var pos = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>(3.0, -1.0),
        vec2<f32>(-1.0, 3.0),
    );
    var out: VsOut;
    out.pos = vec4<f32>(pos[vid % 3u], 0.5, 1.0);
    out.row = s_instance_rows[inst];
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return vec4<f32>(f32(in.row) / 255.0, 0.25, 0.5, 1.0);
}
"#;

    for &(family, shader_id, mat_id) in &[
        (LAYOUT_FAMILY_SCENE_4BGL, 601u32, 701u32),
        (LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE, 602u32, 702u32),
    ] {
        exec.register_shader_program(
            shader_id,
            NativeShaderProgramDesc {
                code: WGSL_G3.to_owned(),
                vertex_entry_point: Some("vs_main".to_owned()),
                fragment_entry_point: Some("fs_main".to_owned()),
                layout_family_id: family as u32,
                primitive_topology: Some("triangle-list".to_owned()),
                color_targets: vec![NativeColorTargetDesc {
                    format: "rgba8unorm".to_owned(),
                    blend_mode: Some("none".to_owned()),
                    blend_state: None,
                    write_mask: None,
                }],
                sample_count: 1,
                label: Some(format!("test.cluster-lod.shader.{shader_id}")),
                ..Default::default()
            },
        )
        .expect("register g3 shader");

        exec.create_material(
            mat_id,
            &NativeMaterialDesc {
                shader_program_id: shader_id,
                layout_family_id: family as u32,
                render_state_bits: 0,
                variant_flags: 0,
                queue: 6100,
                base_color_texture_id: None,
                normal_texture_id: None,
                metallic_roughness_texture_id: None,
                emissive_texture_id: None,
                occlusion_texture_id: None,
                sampler_id: None,
                dynamic_texture_ids: Vec::new(),
                custom_bindings: Vec::new(),
                label: Some(format!("test.cluster-lod.mat.{mat_id}")),
            },
            &[0u8; 64],
        );
    }

    let verts = [0u8; 48 * 3];
    let fallback_ib: Vec<u8> = [0u32, 1, 2].iter().flat_map(|i| i.to_le_bytes()).collect();
    exec.create_mesh(
        801,
        &NativeMeshDesc {
            vertex_layout_id: 0,
            vertex_count: 3,
            index_count: 3,
            is_uint32_index: true,
            topology: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            label: Some("test.cluster-lod.mesh".to_owned()),
            ..Default::default()
        },
        &verts,
        Some(&fallback_ib),
    );

    exec.create_buffer(
        802,
        &NativeBufferDesc {
            label: Some("test.cluster-lod.compacted-ib".to_owned()),
            size: 16,
            usage: (wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::INDEX
                | wgpu::BufferUsages::COPY_DST)
                .bits(),
        },
        Some(&fallback_ib),
    );

    let draw_pair_words: [u32; 10] = [3, 1, 0, 0, 0, 0, 1, 0, 0, 0];
    let draw_pair_bytes: Vec<u8> = draw_pair_words
        .iter()
        .flat_map(|w| w.to_le_bytes())
        .collect();
    exec.create_buffer(
        803,
        &NativeBufferDesc {
            label: Some("test.cluster-lod.draw-pair".to_owned()),
            size: 40,
            usage: (wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::INDIRECT
                | wgpu::BufferUsages::COPY_DST)
                .bits(),
        },
        Some(&draw_pair_bytes),
    );

    let mut row_slices = vec![0u8; 512];
    row_slices[0..4].copy_from_slice(&37u32.to_le_bytes());
    row_slices[256..260].copy_from_slice(&93u32.to_le_bytes());
    exec.create_buffer(
        804,
        &NativeBufferDesc {
            label: Some("test.cluster-lod.row-slices".to_owned()),
            size: 512,
            usage: (wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST).bits(),
        },
        Some(&row_slices),
    );

    exec.upload_visible_surface_data(&[0u32; 4], &[0u8; 112], &[0u8; 144]);

    for &(family, shader_id, mat_id, pso_slot, expected_row, slice_offset, ticket) in &[
        (LAYOUT_FAMILY_SCENE_4BGL, 601u32, 701u32, 1u32, 37u32, 0u32, 910u32),
        (
            LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
            602u32,
            702u32,
            2u32,
            93u32,
            256u32,
            911u32,
        ),
    ] {
        let pso_key = PsoKey::pack(
            shader_id,
            0,
            0,
            PASS_TAG_FORWARD_OPAQUE,
            family,
            0,
            0,
        );
        let [w0, w1, w2, w3] = pso_key.to_u32x4();
        let mut s = Vec::new();
        s.push(cmd_hdr(PHYS_DEF_BINDING_SET, 6));
        s.push(55);
        s.push(1);
        s.push(BINDING_KIND_BUFFER << 16);
        s.push(804);
        s.push(slice_offset);

        s.push(cmd_hdr(PHYS_BEGIN_RENDER_PASS, 11));
        s.push(0);
        s.push(1);
        s.push(OUT_TEX_ID);
        s.push(0);
        s.push(0);
        s.push(0);
        s.push(0f32.to_bits());
        s.push(0f32.to_bits());
        s.push(0f32.to_bits());
        s.push(1f32.to_bits());

        s.push(cmd_hdr(PHYS_SET_PSO, 6));
        s.extend_from_slice(&[w0, w1, w2, w3, pso_slot]);
        s.push(cmd_hdr(PHYS_SET_BIND_GROUP, 3));
        s.extend_from_slice(&[BGL_SLOT_MATERIAL, mat_id]);
        s.push(cmd_hdr(PHYS_SET_BIND_GROUP, 3));
        s.extend_from_slice(&[BGL_SLOT_INSTANCES, 55]);
        s.push(cmd_hdr(PHYS_SET_VB, 4));
        s.extend_from_slice(&[0, 801, 0]);

        // Draw 0: raw compacted u32 IB (flags = 0x8000_0001) + indirect offset 0
        s.push(cmd_hdr(PHYS_SET_IB, 4));
        s.extend_from_slice(&[802, 0x8000_0001, 0]);
        s.push(cmd_hdr(PHYS_DRAW_INDIRECT, 3));
        s.extend_from_slice(&[803, 0x8000_0000]);

        // Draw 1: mesh fallback u32 IB (flags = 1) + indirect offset 20 (indexCount = 0)
        s.push(cmd_hdr(PHYS_SET_IB, 4));
        s.extend_from_slice(&[801, 1, 0]);
        s.push(cmd_hdr(PHYS_DRAW_INDIRECT, 3));
        s.extend_from_slice(&[803, 0x8000_0000 | 20]);

        // Restore default scene group 3
        s.push(cmd_hdr(PHYS_SET_BIND_GROUP, 3));
        s.extend_from_slice(&[BGL_SLOT_INSTANCES, 0]);
        s.push(cmd_hdr(PHYS_END_RENDER_PASS, 1));

        s.push(cmd_hdr(PHYS_REQUEST_READBACK, 4));
        s.extend_from_slice(&[OUT_TEX_ID, ticket, 0]);

        let draws = exec
            .execute_physical_stream(&s, &[])
            .expect("execute paired indirect cluster-lod draw");
        assert_eq!(draws, 1);
        let rb = exec.readback_ticket(ticket).expect("readback out");
        assert_eq!(
            rb.3[0], expected_row as u8,
            "family {family} should read custom @group(3) row {expected_row}, got {}",
            rb.3[0]
        );
    }
}
