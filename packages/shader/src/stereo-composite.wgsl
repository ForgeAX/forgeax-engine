struct StereoUniforms {
  // x: layout (0=side-by-side, 1=top-bottom, 2=anaglyph), y: swapEyes (0|1), z: enabled, w: pad
  params: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_stereo: StereoUniforms;
@group(0) @binding(1) var t_right: texture_2d<f32>;
@group(0) @binding(2) var t_left: texture_2d<f32>;
@group(0) @binding(3) var s_lin: sampler;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (u_stereo.params.z < 0.5) {
    return textureSampleLevel(t_right, s_lin, in.uv, 0.0);
  }
  let stereoMode = u32(u_stereo.params.x + 0.5);
  let swapped = u_stereo.params.y >= 0.5;

  if (stereoMode == 2u) {
    let l = textureSampleLevel(t_left, s_lin, in.uv, 0.0);
    let r = textureSampleLevel(t_right, s_lin, in.uv, 0.0);
    let first = select(l, r, swapped);
    let second = select(r, l, swapped);
    return vec4<f32>(first.r, second.g, second.b, 1.0);
  }

  if (stereoMode == 1u) {
    let is_first = in.uv.y < 0.5;
    let sub_uv = vec2<f32>(in.uv.x, select((in.uv.y - 0.5) * 2.0, in.uv.y * 2.0, is_first));
    let use_left = select(!is_first, is_first, !swapped);
    return select(
      textureSampleLevel(t_right, s_lin, sub_uv, 0.0),
      textureSampleLevel(t_left, s_lin, sub_uv, 0.0),
      use_left,
    );
  }

  // Default: side-by-side (0).
  let is_first = in.uv.x < 0.5;
  let sub_uv = vec2<f32>(select((in.uv.x - 0.5) * 2.0, in.uv.x * 2.0, is_first), in.uv.y);
  let use_left = select(!is_first, is_first, !swapped);
  return select(
    textureSampleLevel(t_right, s_lin, sub_uv, 0.0),
    textureSampleLevel(t_left, s_lin, sub_uv, 0.0),
    use_left,
  );
}
