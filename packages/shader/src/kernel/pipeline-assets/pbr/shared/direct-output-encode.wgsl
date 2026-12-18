
__FX_TPL_0__
fn kernel_encode_direct_output_rgba(
  hdr_in: vec3<f32>,
  alpha_in: f32,
  direct_params: vec4<f32>,
  pixel_pos: vec2<f32>,
) -> vec4<f32> {
  if (direct_params.x < 0.5) {
    return vec4<f32>(hdr_in, alpha_in);
  }
  let mode = u32(direct_params.x + 0.5) - 1u;
  let white_point = select(4.0, direct_params.z, direct_params.z > 0.0);
  let flags = u32(max(direct_params.w, 0.0) + 0.5);
  let gamut = select(OUTPUT_GAMUT_SRGB, OUTPUT_GAMUT_DISPLAY_P3, (flags & 1u) != 0u);
  let use_dither = (flags & 2u) != 0u;
  let use_premul = (flags & 4u) != 0u;
  let tone_in = select(max(hdr_in, vec3<f32>(0.0)), hdr_in, mode == 0u || mode == 2u);
  let ldr = mapTone(tone_in, 1.0, white_point, mode, gamut);
  var out_rgb = clamp(toOutputGamut(ldr, gamut), vec3<f32>(0.0), vec3<f32>(1.0));
  if (direct_params.y > 0.5) {
    out_rgb = linearToSrgbOetf(out_rgb);
  }
  if (use_dither) {
    out_rgb = ditherUnorm8(out_rgb, pixel_pos);
  }
  if (use_premul) {
    out_rgb = out_rgb * alpha_in;
  }
  return vec4<f32>(out_rgb, alpha_in);
}

fn kernel_encode_direct_output(hdr_in: vec3<f32>, direct_params: vec4<f32>) -> vec3<f32> {
  return kernel_encode_direct_output_rgba(hdr_in, 1.0, direct_params, vec2<f32>(0.0)).rgb;
}
