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
  let alpha = saturate(eff_tex_a * u_mat.albedo.a * KERNEL_DEPTH_TINT_ALPHA * v_a);
  let alpha_cutoff = u_mat.pbr_params.z;
