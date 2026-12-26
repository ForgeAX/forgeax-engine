  if (!__FX_SIMPLE_VIEW__) {
    if (u_view.ssr_proj_meta.w > 0.5 && !is_transparent) {
      let ssao_dims = vec2<i32>(textureDimensions(t_ssao_mask, 0));
      let ssao_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), ssao_dims - vec2<i32>(1));
      ao = min(ao, textureLoad(t_ssao_mask, ssao_px, 0).r);
    }
  }