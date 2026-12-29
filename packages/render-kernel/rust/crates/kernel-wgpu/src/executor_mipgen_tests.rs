use super::*;
use forgeax_render_kernel_core::planner::{cmd_header, PHYS_GENERATE_MIPS, PHYS_REQUEST_READBACK};

fn readback_layer_mip_rgba(
    exec: &mut WgpuKernelExecutor,
    tex_id: u32,
    layer: u32,
    mip: u32,
    ticket: u32,
) -> (u32, u32, Vec<u8>) {
    let stream = [
        cmd_header(PHYS_REQUEST_READBACK, 4),
        tex_id,
        ticket,
        (layer << 16) | (mip & 0xFFFF),
    ];
    exec.execute_physical_stream(&stream, &[])
        .expect("execute mip readback");
    let (w, h, _fmt, rgba) = exec.readback_ticket(ticket).expect("readback ticket");
    (w, h, rgba)
}

#[test]
fn per_slice_mipgen_updates_targeted_layer_without_corrupting_sibling_layers() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    const TEX_ID: u32 = 4_201;
    let initial_colors: [[u8; 4]; 6] = [
        [255, 0, 0, 255],
        [0, 255, 0, 255],
        [0, 0, 255, 255],
        [255, 255, 0, 255],
        [0, 255, 255, 255],
        [255, 0, 255, 255],
    ];
    let mut initial_bytes = Vec::with_capacity(4 * 4 * 6 * 4);
    for color in &initial_colors {
        for _ in 0..16 {
            initial_bytes.extend_from_slice(color);
        }
    }
    // 6-layer square 4x4 2D-array texture with 3 mip levels (4x4, 2x2, 1x1).
    // Using 6 square layers also confirms 4-word per-slice mipgen never misroutes a 2D array
    // into cubemap sampling across sibling slices.
    exec.create_texture(
        TEX_ID,
        &NativeTextureDesc {
            width: 4,
            height: 4,
            format_code: 1, // Rgba8Unorm
            usage: 0x01 | 0x02 | 0x04 | 0x10,
            mip_level_count: 3,
            array_layer_count: 6,
            sample_count: 1,
            dimension: None,
            update_texture_id: None,
            label: Some("test.per-slice-mipgen".to_owned()),
            ..Default::default()
        },
        Some(&initial_bytes),
    );

    // 1. Seed baseline mips 1..2 on all 6 slices via explicit per-slice range (0..6).
    let seed_stream = [cmd_header(PHYS_GENERATE_MIPS, 4), TEX_ID, 0, 6];
    let seed_passes = exec
        .execute_physical_stream(&seed_stream, &[])
        .expect("seed all 6 slices");
    assert_eq!(seed_passes, 12, "6 slices * 2 mip levels = 12 passes");
    for (layer, expected) in initial_colors.iter().enumerate() {
        let (w, h, rgba) =
            readback_layer_mip_rgba(&mut exec, TEX_ID, layer as u32, 1, 100 + layer as u32);
        assert_eq!((w, h), (2, 2));
        assert_eq!(
            &rgba[0..4],
            expected,
            "baseline mip 1 mismatch on layer {layer}"
        );
    }

    // 2. Update ONLY layer 2 mip 0 in place and run 4-word per-slice mipgen for (base=2, count=1).
    let updated_l2 = [255u8, 128, 0, 255];
    let l2_bytes = updated_l2.repeat(16);
    exec.write_texture_region(TEX_ID, &l2_bytes, 0, 16, Some(4), 0, 0, 2, 4, 4, 1)
        .expect("write_texture_region layer 2");

    let single_slice_stream = [cmd_header(PHYS_GENERATE_MIPS, 4), TEX_ID, 2, 1];
    let single_passes = exec
        .execute_physical_stream(&single_slice_stream, &[])
        .expect("single-slice mipgen");
    assert_eq!(single_passes, 2, "only layer 2 mips 1..2 should execute");

    let (w2, h2, rgba_l2_m1) = readback_layer_mip_rgba(&mut exec, TEX_ID, 2, 1, 200);
    assert_eq!((w2, h2), (2, 2));
    assert_eq!(&rgba_l2_m1[0..4], &updated_l2, "layer 2 mip 1 must update");
    let (w2b, h2b, rgba_l2_m2) = readback_layer_mip_rgba(&mut exec, TEX_ID, 2, 2, 201);
    assert_eq!((w2b, h2b), (1, 1));
    assert_eq!(&rgba_l2_m2[0..4], &updated_l2, "layer 2 mip 2 must update");

    // Sibling layers must stay completely untouched.
    for (layer, expected) in initial_colors.iter().enumerate() {
        if layer == 2 {
            continue;
        }
        let (_w, _h, rgba) =
            readback_layer_mip_rgba(&mut exec, TEX_ID, layer as u32, 1, 210 + layer as u32);
        assert_eq!(
            &rgba[0..4],
            expected,
            "sibling layer {layer} mip 1 must not be corrupted"
        );
    }

    // 3. Update contiguous layers 4..6 in one depth=2 write and regenerate ONLY (base=4, count=2).
    let updated_l4 = [64u8, 192, 32, 255];
    let updated_l5 = [32u8, 64, 192, 255];
    let mut l45_bytes = Vec::with_capacity(4 * 4 * 2 * 4);
    for _ in 0..16 {
        l45_bytes.extend_from_slice(&updated_l4);
    }
    for _ in 0..16 {
        l45_bytes.extend_from_slice(&updated_l5);
    }
    exec.write_texture_region(TEX_ID, &l45_bytes, 0, 16, Some(4), 0, 0, 4, 4, 4, 2)
        .expect("write_texture_region layers 4..6");

    let two_slice_stream = [cmd_header(PHYS_GENERATE_MIPS, 4), TEX_ID, 4, 2];
    let two_passes = exec
        .execute_physical_stream(&two_slice_stream, &[])
        .expect("two-slice mipgen");
    assert_eq!(two_passes, 4, "layers 4..6 * 2 mip levels = 4 passes");

    assert_eq!(
        &readback_layer_mip_rgba(&mut exec, TEX_ID, 4, 1, 300).2[0..4],
        &updated_l4
    );
    assert_eq!(
        &readback_layer_mip_rgba(&mut exec, TEX_ID, 5, 1, 301).2[0..4],
        &updated_l5
    );
    assert_eq!(
        &readback_layer_mip_rgba(&mut exec, TEX_ID, 2, 1, 302).2[0..4],
        &updated_l2,
        "previously updated layer 2 must remain intact"
    );
    assert_eq!(
        &readback_layer_mip_rgba(&mut exec, TEX_ID, 3, 1, 303).2[0..4],
        &initial_colors[3],
        "adjacent sibling layer 3 must remain intact"
    );

    // 4. Empty or out-of-range slice requests execute 0 passes cleanly.
    let empty_passes = exec
        .execute_physical_stream(&[cmd_header(PHYS_GENERATE_MIPS, 4), TEX_ID, 2, 0], &[])
        .expect("empty layer range");
    assert_eq!(empty_passes, 0);
    let oob_passes = exec
        .execute_physical_stream(&[cmd_header(PHYS_GENERATE_MIPS, 4), TEX_ID, 99, 2], &[])
        .expect("out-of-range layer range");
    assert_eq!(oob_passes, 0);
}

#[test]
fn generate_mips_rejects_malformed_physical_word_len() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let bad_3 = [cmd_header(PHYS_GENERATE_MIPS, 3), 1, 0];
    assert!(matches!(
        exec.execute_physical_stream(&bad_3, &[]),
        Err(NativeKernelError::MalformedPhysicalStream(_))
    ));
    let bad_5 = [cmd_header(PHYS_GENERATE_MIPS, 5), 1, 0, 1, 2];
    assert!(matches!(
        exec.execute_physical_stream(&bad_5, &[]),
        Err(NativeKernelError::MalformedPhysicalStream(_))
    ));
}
