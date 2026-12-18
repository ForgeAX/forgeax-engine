
struct BgCubeUniform {
  inv_view_proj: mat4x4<f32>,
  rot_row0: vec4<f32>,
  rot_row1: vec4<f32>,
  rot_row2: vec4<f32>,
  params: vec4<f32>, // [intensity, blur_lod, 0, 0]
  direct_params: vec4<f32>, // [mode+1, encodeSrgb, whitePointOrExposure, flags]
};
@group(0) @binding(0) var t_bg_cube: texture_cube<f32>;
@group(0) @binding(1) var s_bg: sampler;
@group(0) @binding(2) var<uniform> u_bg: BgCubeUniform;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) ndc: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.ndc = p[idx];
  return o;
}
__FX_TPL_0__
__FX_TPL_1__
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let near_w = u_bg.inv_view_proj * vec4<f32>(in.ndc, 1.0, 1.0);
  let far_w = u_bg.inv_view_proj * vec4<f32>(in.ndc, 0.0, 1.0);
  let raw_dir = far_w.xyz / select(far_w.w, 1e-5, abs(far_w.w) < 1e-5)
              - near_w.xyz / select(near_w.w, 1e-5, abs(near_w.w) < 1e-5);
  let dir_len2 = dot(raw_dir, raw_dir);
  let dir = raw_dir * inverseSqrt(max(dir_len2, 1e-12));
  let rot_d = vec3<f32>(
    dot(u_bg.rot_row0.xyz, dir),
    dot(u_bg.rot_row1.xyz, dir),
    dot(u_bg.rot_row2.xyz, dir),
  );
  let rot_len2 = dot(rot_d, rot_d);
  let sample_dir = rot_d * inverseSqrt(max(rot_len2, 1e-12));
  let col = textureSampleLevel(t_bg_cube, s_bg, sample_dir, u_bg.params.y).rgb * u_bg.params.x;
  let exp_scale = select(1.0, u_bg.direct_params.z, u_bg.direct_params.z > 0.0);
  let hdr = kernel_sanitize_hdr(col) * exp_scale;
  return vec4<f32>(kernel_encode_direct_output_rgba(hdr, 1.0, u_bg.direct_params, in.pos.xy).rgb, 1.0);
}
