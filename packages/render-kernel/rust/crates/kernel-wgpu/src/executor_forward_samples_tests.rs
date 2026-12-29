use super::*;
use forgeax_render_kernel_core::pso::LAYOUT_FAMILY_SCENE_4BGL;

// A pass with a bound PSO and no draw is enough to observe attachment state.
// No shader or mesh registration is needed for the stream scan.
fn forward_pass(tag: u8, samples: u32) -> Vec<u32> {
    let header = |op: u16, words: u32| (words << 16) | u32::from(op);
    let mut words = vec![
        header(PHYS_ENSURE_POOL_TEX, 7),
        1,
        (samples << 8) | 1,
        16,
        16,
        (1 << 16) | 1,
        0x10,
    ];
    words.extend([
        header(PHYS_BEGIN_RENDER_PASS, 11),
        0,
        1,
        TEMP_TEXTURE_TAG_BIT | 1,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
    ]);
    words.extend([
        header(PHYS_SET_PSO, 6),
        (2 << 8) | u32::from(tag),
        1,
        0,
        u32::from(LAYOUT_FAMILY_SCENE_4BGL) << 16,
        0,
    ]);
    words.push(header(PHYS_END_RENDER_PASS, 1));
    words
}

#[test]
fn prewarm_forward_samples_follow_current_stream_when_one_pass_is_hidden() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let opaque = forward_pass(PASS_TAG_FORWARD_OPAQUE, 1);
    let transparent = forward_pass(PASS_TAG_FORWARD_TRANSPARENT, 4);
    let mixed = [opaque.as_slice(), transparent.as_slice()].concat();
    exec.prewarm_stream_pipelines(&mixed).unwrap();
    assert_eq!(exec.observed_opaque_pass.as_ref().unwrap().1, 1);
    assert_eq!(exec.observed_transparent_pass.as_ref().unwrap().1, 4);
    // Repeating a mixed stream, or submitting unrelated work, retains both.
    exec.last_prewarmed_resource_gen = 17;
    exec.prewarm_stream_pipelines(&mixed).unwrap();
    exec.prewarm_stream_pipelines(&[]).unwrap();
    assert_eq!(exec.last_prewarmed_resource_gen, 17);
    assert!(exec.observed_transparent_pass.is_some());

    // The transparent effect retains a stencil attachment that the current
    // opaque pass does not use. A whole-signature fallback would lose it.
    let mut effect = (
        9,
        4,
        vec![wgpu::TextureFormat::Rgba16Float],
        Some(wgpu::TextureFormat::Depth32FloatStencil8),
    );
    exec.observed_transparent_pass = Some(effect.clone());
    exec.prewarm_stream_pipelines(&opaque).unwrap();
    effect.1 = 1;
    assert_eq!(exec.observed_transparent_pass, Some(effect.clone()));
    assert_eq!(exec.last_prewarmed_resource_gen, 0);
    let mut opaque_sig = exec.observed_opaque_pass.clone().unwrap();
    assert_eq!(opaque_sig.1, 1);

    // Matching samples leave the hint and the prewarm cache untouched.
    exec.last_prewarmed_resource_gen = 21;
    exec.prewarm_stream_pipelines(&opaque).unwrap();
    assert_eq!(exec.observed_transparent_pass, Some(effect));
    assert_eq!(exec.last_prewarmed_resource_gen, 21);

    // Exercise the reverse transition, keeping the opaque attachment ID.
    exec.prewarm_stream_pipelines(&transparent).unwrap();
    opaque_sig.1 = 4;
    assert_eq!(exec.observed_opaque_pass, Some(opaque_sig));
    assert_eq!(exec.observed_transparent_pass.as_ref().unwrap().1, 4);
    assert_eq!(exec.last_prewarmed_resource_gen, 0);
}

#[test]
fn prewarm_forward_samples_ignore_raw_and_non_surface_pipeline_commands() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    // The RHI passthrough writes a slot with a zero key. A direct screen
    // shader also packs tag zero, but neither describes a scene surface.
    let mut screen = forward_pass(PASS_TAG_FORWARD_OPAQUE, 1);
    let key = screen.len() - 6;
    screen[key..key + 4].copy_from_slice(&[1 << 8, 3, 0, 0]);
    let mut raw = screen.clone();
    raw[key..key + 4].fill(0);
    let mut stream = forward_pass(PASS_TAG_FORWARD_OPAQUE, 4);
    stream.extend_from_slice(&raw);
    stream.extend_from_slice(&screen);
    exec.prewarm_stream_pipelines(&stream).unwrap();
    let observed = exec.observed_opaque_pass.clone().unwrap();
    assert_eq!((observed.0, observed.1), (2, 4));
    exec.last_prewarmed_resource_gen = 21;
    exec.prewarm_stream_pipelines(&raw).unwrap();
    exec.prewarm_stream_pipelines(&screen).unwrap();
    assert_eq!(exec.observed_opaque_pass, Some(observed));
    assert_eq!(exec.last_prewarmed_resource_gen, 21);
}

#[test]
fn format_supports_blending_rejects_integer_and_unblendable_formats() {
    use super::super::executor_pipelines::format_supports_blending;

    let base = wgpu::Features::empty();
    assert!(!format_supports_blending(wgpu::TextureFormat::Rg32Uint, base));
    assert!(!format_supports_blending(wgpu::TextureFormat::R32Uint, base));
    assert!(!format_supports_blending(wgpu::TextureFormat::Rgba32Uint, base));
    assert!(!format_supports_blending(wgpu::TextureFormat::R32Float, base));
    assert!(!format_supports_blending(wgpu::TextureFormat::Rgba32Float, base));
    assert!(format_supports_blending(wgpu::TextureFormat::Rgba8Unorm, base));
    assert!(format_supports_blending(wgpu::TextureFormat::Rgba16Float, base));
    assert!(format_supports_blending(wgpu::TextureFormat::Bgra8Unorm, base));
    assert!(format_supports_blending(
        wgpu::TextureFormat::Rg11b10Ufloat,
        wgpu::Features::RG11B10UFLOAT_RENDERABLE,
    ));
    assert!(format_supports_blending(
        wgpu::TextureFormat::R32Float,
        wgpu::Features::FLOAT32_BLENDABLE,
    ));
}

#[test]
fn prewarm_forward_samples_skip_mrt_non_blendable_and_explicit_color_targets() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    let header = |op: u16, words: u32| (words << 16) | u32::from(op);

    // 1. Non-blendable Rg32Uint (format code 41) single-attachment pass must be skipped.
    let mut rg32u_stream = vec![
        header(PHYS_ENSURE_POOL_TEX, 7),
        10,
        (1 << 8) | 41, // Rg32Uint, samples=1
        16,
        16,
        (1 << 16) | 1,
        0x10,
    ];
    rg32u_stream.extend([
        header(PHYS_BEGIN_RENDER_PASS, 11),
        0,
        1,
        TEMP_TEXTURE_TAG_BIT | 10,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
    ]);
    rg32u_stream.extend([
        header(PHYS_SET_PSO, 6),
        (5 << 8) | u32::from(PASS_TAG_FORWARD_OPAQUE),
        1,
        0,
        u32::from(LAYOUT_FAMILY_SCENE_4BGL) << 16,
        0,
    ]);
    rg32u_stream.push(header(PHYS_END_RENDER_PASS, 1));
    exec.prewarm_stream_pipelines(&rg32u_stream).unwrap();
    assert!(
        exec.observed_opaque_pass.is_none(),
        "non-blendable Rg32Uint pass must not be recorded as observed_opaque_pass"
    );

    // 2. MRT (2 color attachments) pass must be skipped.
    let mut mrt_stream = vec![
        header(PHYS_ENSURE_POOL_TEX, 7),
        11,
        (1 << 8) | 1, // Rgba8Unorm
        16,
        16,
        (1 << 16) | 1,
        0x10,
        header(PHYS_ENSURE_POOL_TEX, 7),
        12,
        (1 << 8) | 1, // Rgba8Unorm
        16,
        16,
        (1 << 16) | 1,
        0x10,
    ];
    mrt_stream.extend([
        header(PHYS_BEGIN_RENDER_PASS, 19),
        0,
        2,
        TEMP_TEXTURE_TAG_BIT | 11,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        TEMP_TEXTURE_TAG_BIT | 12,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
    ]);
    mrt_stream.extend([
        header(PHYS_SET_PSO, 6),
        (6 << 8) | u32::from(PASS_TAG_FORWARD_TRANSPARENT),
        1,
        0,
        u32::from(LAYOUT_FAMILY_SCENE_4BGL) << 16,
        0,
    ]);
    mrt_stream.push(header(PHYS_END_RENDER_PASS, 1));
    exec.prewarm_stream_pipelines(&mrt_stream).unwrap();
    assert!(
        exec.observed_transparent_pass.is_none(),
        "MRT pass must not be recorded as observed_transparent_pass"
    );

    // 3. Single blendable attachment, but shader declares explicit `color_targets`, must be skipped.
    let explicit_shader_id = 42u32;
    let wgsl = r#"
@vertex fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(1.0);
}
"#;
    exec.register_shader_program(
        explicit_shader_id,
        crate::types::NativeShaderProgramDesc {
            code: wgsl.to_owned(),
            layout_family_id: u32::from(LAYOUT_FAMILY_SCENE_4BGL),
            color_targets: vec![crate::types::NativeColorTargetDesc {
                format: "rgba16float".to_owned(),
                blend_mode: Some("none".to_owned()),
                blend_state: None,
                write_mask: None,
            }],
            ..Default::default()
        },
    )
    .expect("register explicit-target shader");
    let mut explicit_stream = forward_pass(PASS_TAG_FORWARD_OPAQUE, 1);
    let pso_idx = explicit_stream.len() - 6;
    explicit_stream[pso_idx + 1] = explicit_shader_id;
    exec.prewarm_stream_pipelines(&explicit_stream).unwrap();
    assert!(
        exec.observed_opaque_pass.is_none(),
        "override shader declaring explicit color_targets must not pollute observed_opaque_pass"
    );
}
