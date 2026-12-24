  let fb_clearcoat = saturate(u_draw.physical0.x__FX_COAT_FACTOR__);
  let fb_cc_rough = clamp(specularAntiAliasedRoughness(max(u_draw.physical0.y__FX_COAT_ROUGHNESS__, 0.045), fb_normal_spread), 0.045, 1.0);
__FX_SHEEN_PARAMS__
  let fb_sheen = u_draw.physical1.w;
  let fb_sheen_color = u_draw.physical1.rgb;
  let fb_sheen_rough = clamp(u_draw.physical0.z, 0.07, 1.0);
__FX_ANISO_PARAMS__
  let fb_aniso_signed = clamp(u_draw.physical2.x, -1.0, 1.0);
  let fb_aniso = abs(fb_aniso_signed);
  let fb_aniso_rot = u_draw.physical2.y;
  var fb_aniso_t = vec3<f32>(1.0, 0.0, 0.0);
  var fb_aniso_b = vec3<f32>(0.0, 1.0, 0.0);
  var fb_aniso_geom_b = vec3<f32>(0.0, 1.0, 0.0);
  if (fb_aniso > 0.001) {
    let fb_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.y) > 0.99);
    let fb_t_proj = in.world_t.xyz - n * dot(in.world_t.xyz, n);
    let fb_has_t = abs(in.world_t.w) > 1e-4 && dot(fb_t_proj, fb_t_proj) > 1e-8;
    let fb_bt = select(normalize(cross(fb_up, n)), normalize(fb_t_proj), fb_has_t);
    let fb_bb = normalize(cross(n, fb_bt) * select(1.0, -1.0, fb_has_t && in.world_t.w < 0.0));
    let fb_ca = cos(fb_aniso_rot);
    let fb_sa = sin(fb_aniso_rot);
    let fb_rt = fb_bt * fb_ca + fb_bb * fb_sa;
    let fb_rb = fb_bb * fb_ca - fb_bt * fb_sa;
    fb_aniso_t = select(fb_rb, fb_rt, fb_aniso_signed >= 0.0);
    fb_aniso_b = select(-fb_rt, fb_rb, fb_aniso_signed >= 0.0);
    fb_aniso_geom_b = fb_aniso_b;
  }
