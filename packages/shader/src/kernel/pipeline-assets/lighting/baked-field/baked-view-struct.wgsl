
struct BakedViewUniform {
  inv_view_proj: mat4x4<f32>,
  inv_view: mat4x4<f32>,
  cam_pos_normal_mode: vec4<f32>,
  gather_dims: vec4<u32>,
  sky_color_intensity: vec4<f32>,
  ground_color_env: vec4<f32>,
  hemi_dir_pad: vec4<f32>,
  env_sky_sh: array<vec4<f32>, 7>,
};

fn decodeKernelGBufferNormal(raw: vec3<f32>, normal_mode: u32, inv_view: mat4x4<f32>) -> vec3<f32> {
  if (normal_mode == 2u) {
    let len2 = dot(raw, raw);
    return select(vec3<f32>(0.0, 1.0, 0.0), raw * inverseSqrt(len2), len2 > 1e-10);
  }
  let vn = select(raw, raw * 2.0 - vec3<f32>(1.0), normal_mode == 1u);
  let wn = (inv_view * vec4<f32>(vn, 0.0)).xyz;
  let len2 = dot(wn, wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn * inverseSqrt(len2), len2 > 1e-10);
}

fn receiverWorldPosition(pixel: vec2<u32>, depth: f32, extent: vec2<u32>, inv_vp: mat4x4<f32>) -> vec3<f32> {
  let uv = (vec2<f32>(pixel) + vec2<f32>(0.5)) / vec2<f32>(extent);
  let p = inv_vp * vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), depth, 1.0);
  return p.xyz / p.w;
}
