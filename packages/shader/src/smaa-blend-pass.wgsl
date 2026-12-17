// SMAA 1x Medium neighborhood blending pass (linear + fused sRGB display OETF).
// Adapted from Three.js r184 SMAANode and SMAA v2.8. See packages/shader/NOTICE.
#import forgeax_view::smaa_blend::{smaaBlend}

struct SmaaVsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> SmaaVsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return SmaaVsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var smaa_source: texture_2d<f32>;
@group(0) @binding(1) var blendTexture: texture_2d<f32>;

#ifdef SMAA_ENCODE_SRGB
fn encode_srgb_ch(c: f32) -> f32 {
  let v = clamp(c, 0.0, 1.0);
  return select(1.055 * pow(v, 1.0 / 2.4) - 0.055, v * 12.92, v <= 0.0031308);
}

@fragment
fn fs_smaa_encode(in: SmaaVsOut) -> @location(0) vec4<f32> {
  let c = smaaBlend(smaa_source, blendTexture, vec2<i32>(in.position.xy));
  let srgb = vec3<f32>(encode_srgb_ch(c.r), encode_srgb_ch(c.g), encode_srgb_ch(c.b));
  return vec4<f32>(srgb, clamp(c.a, 0.0, 1.0));
}
#else
@fragment
fn fs_main(in: SmaaVsOut) -> @location(0) vec4<f32> {
  return smaaBlend(smaa_source, blendTexture, vec2<i32>(in.position.xy));
}
#endif
