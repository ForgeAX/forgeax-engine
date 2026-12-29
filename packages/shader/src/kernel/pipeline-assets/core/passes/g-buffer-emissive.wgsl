__FX_TPL_0__
__FX_TPL_1__
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_2__

__FX_TPL_3__
__FX_TPL_4__

__FX_TPL_5__

__FX_TPL_6__

__FX_TPL_7__

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let flip_y = (mat_flags & 16u) != 0u;
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);
  let surface_mip_bias = bitcast<f32>(u_view.view_flags.z);
  let tex_a = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, surface_mip_bias).a;
  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, surface_mip_bias);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex_a, tex_a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let alpha = saturate(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a);
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618033989);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, sample_uv, surface_mip_bias).rgb;
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  let emissive = max(u_mat.emissive_occ.rgb * emissive_tex, vec3<f32>(0.0));
  return vec4<f32>(emissive, 1.0);
}
