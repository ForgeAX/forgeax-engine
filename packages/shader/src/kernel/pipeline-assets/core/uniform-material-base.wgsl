  let v_col = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_draw.albedo.rgb * v_col.rgb;
  let alpha = saturate(eff_tex_a * u_draw.albedo.a * v_col.a);

  if ((mat_flags & 2u) != 0u && alpha <= u_draw.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < _fb_ah_t) {
    discard;
  }
  let is_transparent = (mat_flags & 1u) != 0u;
  let is_premul = (mat_flags & 1024u) != 0u;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let is_unlit = (mat_flags & 8u) != 0u;
