
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct DepthMaskVsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) world_pos: vec3<f32>,
  @location(2) @interpolate(flat) tint_a: f32,
  @location(3) local_pos: vec3<f32>,
  @location(4) @interpolate(flat) lod_fade: f32,
  @location(5) v_alpha: f32,
};

@vertex
fn vs_depth_masked(
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
#ifdef FORWARD_SKINNED
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,
#endif
  @builtin(instance_index) inst: u32,
) -> DepthMaskVsOut {
  let obj_idx = s_instance_rows[inst];
  let obj = s_objects[obj_idx];
#ifdef FORWARD_SKINNED
FORWARD_SKIN_MATRIX_STMT
  let wp = skin_mat * vec4<f32>(pos, 1.0);
#else
  let wp = obj.world * vec4<f32>(pos, 1.0);
#endif
  var out: DepthMaskVsOut;
  out.pos = u_view.view_proj * wp;
  out.uv = uv;
  out.world_pos = wp.xyz;
  out.local_pos = pos;
  let has_tint = obj.params0.w > 0.0;
  out.tint_a = select(1.0, obj.params0.a, has_tint);
  out.lod_fade = obj.params1.x;
  let has_vcolor = tangent.w > 1.5;
  out.v_alpha = select(1.0, select(1.0, saturate(tangent.w - 3.0), tangent.w >= 2.5), has_vcolor);
  return out;
}

@fragment
fn fs_depth_masked(in: DepthMaskVsOut) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let occ_tex_raw = textureSample(t_occlusion, s_albedo, sample_uv);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let alpha = saturate(eff_tex_a * u_mat.albedo.a * in.tint_a * v_a);
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618033989);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  applyLodCoverage(in.pos.xy, in.lod_fade);
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  forward_clip_planes_guard(in.world_pos);
}
