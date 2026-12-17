use super::*;

#[test]
fn cap_mobile_sampled_texture_skips_compressed_mips_and_downsamples_rgba8() {
    // 1. Multi-mip ASTC 4x4 1024x1024 (2 mips: 1024x1024 = 1 MiB, 512x512 = 256 KiB)
    let astc_fmt = wgpu::TextureFormat::Astc {
        block: wgpu::AstcBlock::B4x4,
        channel: wgpu::AstcChannel::UnormSrgb,
    };
    let mut astc_bytes = vec![0xAAu8; 1024 * 1024];
    astc_bytes.extend(std::iter::repeat_n(0x55u8, 512 * 512));
    let (w, h, mips, data) = WgpuKernelExecutor::cap_mobile_sampled_texture(
        astc_fmt,
        1024,
        1024,
        1,
        2,
        &astc_bytes,
        512,
    );
    assert_eq!((w, h, mips), (512, 512, 1));
    assert_eq!(data.len(), 512 * 512);
    assert_eq!(data[0], 0x55);

    // 2. Multi-mip ASTC 4x4 2D-Array 1024x1024x4 -> 512x512x4
    let mut astc_arr = vec![0xBBu8; 1024 * 1024 * 4];
    astc_arr.extend(std::iter::repeat_n(0x66u8, 512 * 512 * 4));
    let (aw, ah, amips, adata) = WgpuKernelExecutor::cap_mobile_sampled_texture(
        astc_fmt, 1024, 1024, 4, 2, &astc_arr, 512,
    );
    assert_eq!((aw, ah, amips), (512, 512, 1));
    assert_eq!(adata.len(), 512 * 512 * 4);
    assert_eq!(adata[0], 0x66);

    // 3. Single-mip RGBA8 1024x1024 with mipgen (11 mips requested) -> 512x512 (10 mips)
    let rgba_1k = [200u8, 100, 50, 255].repeat(1024 * 1024);
    let (rw, rh, rmips, rdata) = WgpuKernelExecutor::cap_mobile_sampled_texture(
        wgpu::TextureFormat::Rgba8UnormSrgb,
        1024,
        1024,
        1,
        11,
        &rgba_1k,
        512,
    );
    assert_eq!((rw, rh, rmips), (512, 512, 10));
    assert_eq!(rdata.len(), 512 * 512 * 4);
    assert_eq!(&rdata[0..4], &[200, 100, 50, 255]);

    // 4. Gamma-correct linear averaging for sRGB 2x2 downsample (checkerboard 0 & 255 -> ~188, not 128)
    let mut checker = vec![0u8; 4 * 4 * 4];
    for y in 0..4 {
        for x in 0..4 {
            let v = if (x + y) % 2 == 0 { 255u8 } else { 0u8 };
            let o = (y * 4 + x) * 4;
            checker[o] = v;
            checker[o + 1] = v;
            checker[o + 2] = v;
            checker[o + 3] = 255;
        }
    }
    let (cw, ch, _, cdata) = WgpuKernelExecutor::cap_mobile_sampled_texture(
        wgpu::TextureFormat::Rgba8UnormSrgb,
        4,
        4,
        1,
        1,
        &checker,
        2,
    );
    assert_eq!((cw, ch), (2, 2));
    assert!((185..=190).contains(&cdata[0]), "expected linear-space sRGB midpoint ~188, got {}", cdata[0]);
    assert_eq!(cdata[3], 255);
}

#[test]
fn mobile_sampled_texture_max_dim_scales_with_budget_and_keeps_compressed_at_512() {
    const MIB: u64 = 1024 * 1024;
    let astc_fmt = wgpu::TextureFormat::Astc {
        block: wgpu::AstcBlock::B4x4,
        channel: wgpu::AstcChannel::UnormSrgb,
    };
    // Compressed textures and multi-layer 2D-Arrays stay strictly at 512px.
    assert_eq!(WgpuKernelExecutor::mobile_sampled_texture_max_dim(astc_fmt, 4096, 2286, 1, 0), 512);
    assert_eq!(WgpuKernelExecutor::mobile_sampled_texture_max_dim(astc_fmt, 512, 512, 16, 0), 512);
    assert_eq!(
        WgpuKernelExecutor::mobile_sampled_texture_max_dim(wgpu::TextureFormat::Rgba8UnormSrgb, 512, 512, 16, 0),
        512
    );
    // Lightweight residency (< 32 MiB) preserves single-layer uncompressed textures up to 2048px.
    assert_eq!(
        WgpuKernelExecutor::mobile_sampled_texture_max_dim(wgpu::TextureFormat::Rgba8UnormSrgb, 2048, 1143, 1, 12 * MIB),
        2048
    );
    assert_eq!(
        WgpuKernelExecutor::mobile_sampled_texture_max_dim(wgpu::TextureFormat::Rgba8Unorm, 2048, 2048, 1, 0),
        2048
    );
    // Heavy 3D world residency (>= 32 MiB) tightens automatically to 512px.
    assert_eq!(
        WgpuKernelExecutor::mobile_sampled_texture_max_dim(wgpu::TextureFormat::Rgba8UnormSrgb, 2048, 1143, 1, 40 * MIB),
        512
    );
    assert_eq!(
        WgpuKernelExecutor::mobile_sampled_texture_max_dim(wgpu::TextureFormat::Rgba8Unorm, 2048, 2048, 1, 64 * MIB),
        512
    );
    // Verify multi-layer 2D-Array RGBA8 2x2 downsampling preserves each layer independently.
    let mut arr = vec![0u8; 4 * 4 * 4 * 2];
    for i in 0..(4 * 4) {
        arr[i * 4] = 40;
        arr[i * 4 + 3] = 255;
        let o1 = 4 * 4 * 4 + i * 4;
        arr[o1 + 1] = 200;
        arr[o1 + 3] = 255;
    }
    let (aw, ah, _, adata) = WgpuKernelExecutor::cap_mobile_sampled_texture(
        wgpu::TextureFormat::Rgba8Unorm,
        4,
        4,
        2,
        1,
        &arr,
        2,
    );
    assert_eq!((aw, ah), (2, 2));
    assert_eq!(adata.len(), 2 * 2 * 4 * 2);
    assert_eq!(adata[0], 40);
    assert_eq!(adata[1], 0);
    assert_eq!(adata[2 * 2 * 4], 0);
    assert_eq!(adata[2 * 2 * 4 + 1], 200);
}


#[test]
fn parallel_render_prewarm_deduplicates_pipelines_and_populates_alias_slots() {
    use super::executor_pipelines::RenderPrewarmRequest;
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let code = r#"
@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(0.2, 0.6, 0.9, 1.0);
}
"#;
    for id in [401, 402] {
        exec.register_shader_program(
            id,
            NativeShaderProgramDesc { code: code.to_owned(), ..Default::default() },
        ).expect("register shader");
    }
    let request = |id: u32, slot| RenderPrewarmRequest {
        words: [0, id, 0, 0],
        slot,
        samples: 1,
        color_formats: vec![exec.swapchain_format()],
        depth_format: None,
    };
    let requests = vec![request(401, 10), request(402, 11), request(401, 12)];
    assert_eq!(exec.prewarm_render_batch(requests.clone()), 2);
    for slot in [10, 11, 12] {
        assert!(exec.get_pso_slot(slot, 1).is_some());
    }
    assert_eq!(exec.prewarm_render_batch(requests), 0);
}
