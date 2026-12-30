
  let _obj_flags = select(0u, 1u, in.obj_meta.x != 0u) | select(0u, 2u, skip_fog);
  let _d_f0_s = dot(f0_dielectric, vec3<f32>(0.2126, 0.7152, 0.0722));
  let _c_model = STD_COMPACT_MODEL_EXPR;
  let _c_out = encodeCompactStandardGBuffer(
    n, roughness, base, metallic, _d_f0_s, ao, emissive, alpha,
    vec4<u32>(in.obj_meta.y, 0u, 0u, 0u), STD_COMPACT_CUSTOM_D_EXPR, _obj_flags, _c_model,
    vec4<f32>(diff_trans_color, diff_trans_factor),
  );
  out.gbuffer_a = _c_out.a;
  out.gbuffer_b = _c_out.b;
  out.gbuffer_c = _c_out.c;
  out.gbuffer_d = _c_out.d;
#ifdef STD_GBUFFER_COMPACT_CHANNELS
  out.receiver_channels = in.obj_meta.y;
#endif
