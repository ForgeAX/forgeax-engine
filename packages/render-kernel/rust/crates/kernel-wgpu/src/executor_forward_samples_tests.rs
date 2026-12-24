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
