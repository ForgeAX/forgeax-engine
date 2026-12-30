struct FallbackDepthUniform {
  world: mat4x4<f32>,
  view_proj: mat4x4<f32>,
  skin_meta: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  alpha_meta: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_depth: FallbackDepthUniform;
@group(0) @binding(2) var t_albedo: texture_2d<f32>;
@group(0) @binding(3) var s_albedo: sampler;
@group(0) @binding(4) var t_occlusion: texture_2d<f32>;

struct FallbackDepthMaskedVsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) v_alpha: f32,
};

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
  @location(1) _normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
#ifdef KERNEL_FALLBACK_HAS_SKIN_IN
KERNEL_FALLBACK_SKIN_IN_STMT
#endif
) -> FallbackDepthMaskedVsOut {
KERNEL_FALLBACK_SKIN_MAT_STMT
  let world_pos = model_mat * vec4<f32>(pos, 1.0);
  var clip = u_depth.view_proj * world_pos;
  if (u_depth.skin_meta.z > 0.0 && u_depth.skin_meta.w > 0.0) {
    clip.z = min(clip.z, clip.w);
  }
  let has_vcolor = tangent.w > 1.5;
  var out: FallbackDepthMaskedVsOut;
  out.pos = clip;
  out.uv = uv;
  out.v_alpha = select(1.0, select(1.0, saturate(tangent.w - 3.0), tangent.w >= 2.5), has_vcolor);
  return out;
}

@fragment
fn fs_shadow_masked(in: FallbackDepthMaskedVsOut) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(max(u_depth.alpha_meta.x, 0.0) + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex_a = textureSample(t_albedo, s_albedo, sample_uv).a;
  let alpha_tex_raw = textureSample(t_occlusion, s_albedo, sample_uv);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(alpha_tex_raw.r, alpha_tex_raw.g, alpha_ch == 1u),
    select(alpha_tex_raw.b, alpha_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex_a, tex_a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let alpha = saturate(eff_tex_a * u_depth.uv_xform1.z * v_a);
  if (alpha <= u_depth.uv_xform1.w) {
    discard;
  }
}