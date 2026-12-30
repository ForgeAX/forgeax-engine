
fn SOLAR_TRANSMITTANCE_SPHERE_HIT_FN(p: vec3<f32>, d: vec3<f32>, r: f32) -> vec2<f32> {
  let b = dot(p, d);
  let lp = length(p);
  let c = (lp - r) * (lp + r);
  let disc = b * b - c;
  if (disc < 0.0) { return vec2<f32>(-1.0); }
  let root = sqrt(disc);
  return vec2<f32>(-b - root, -b + root);
}

fn SOLAR_TRANSMITTANCE_FN(world_pos: vec3<f32>, to_sun: vec3<f32>) -> vec3<f32> {
  if (SOLAR_VIEW_UNIFORM.atmo_aerial[2].x <= 0.0) {
    return vec3<f32>(1.0);
  }
  let ground = SOLAR_VIEW_UNIFORM.atmo_aerial[6].yzw;
  if (__FX_SIMPLE_VIEW__ || ground.x >= 0.0) { return ground; }
  let bottom_r = SOLAR_VIEW_UNIFORM.atmo_aerial[2].x;
  let top_r = bottom_r + SOLAR_VIEW_UNIFORM.atmo_aerial[2].y;
#ifdef SOLAR_GATED_PLANET_ORIGIN
  let pvt = select(vec3<f32>(0.0), SOLAR_VIEW_UNIFORM.translated_world_origin.xyz, SOLAR_VIEW_UNIFORM.subsurface_profile_meta.z != 0u);
#else
  let pvt = SOLAR_VIEW_UNIFORM.translated_world_origin.xyz;
#endif
  var origin = (world_pos - pvt) * 0.001 + vec3<f32>(0.0, bottom_r, 0.0);
  let orig_len = length(origin);
  if (orig_len < bottom_r + 0.001) {
    origin = select(
      vec3<f32>(0.0, bottom_r + 0.001, 0.0),
      origin * ((bottom_r + 0.001) / orig_len),
      orig_len > 1e-4,
    );
  }
  let g_hit = SOLAR_TRANSMITTANCE_SPHERE_HIT_FN(origin, to_sun, bottom_r);
  if (g_hit.x > 0.0 && g_hit.y > 0.0) {
    return vec3<f32>(0.0);
  }
  let t_hit = SOLAR_TRANSMITTANCE_SPHERE_HIT_FN(origin, to_sun, top_r);
  if (t_hit.y <= 0.0) {
    return vec3<f32>(1.0);
  }
  let ray_b = SOLAR_VIEW_UNIFORM.atmo_aerial[3].xyz;
  let hr = SOLAR_VIEW_UNIFORM.atmo_aerial[3].w;
  let mie_ext = SOLAR_VIEW_UNIFORM.atmo_aerial[4].x + SOLAR_VIEW_UNIFORM.atmo_aerial[4].y;
  let hm = SOLAR_VIEW_UNIFORM.atmo_aerial[4].z;
  let oz_b = SOLAR_VIEW_UNIFORM.atmo_aerial[5].xyz;
  let oz_h = SOLAR_VIEW_UNIFORM.atmo_aerial[5].w;
  let oz_w = SOLAR_VIEW_UNIFORM.atmo_aerial[6].x;
  let sun_steps = select(16u, u32(SOLAR_VIEW_UNIFORM.atmo_aerial[6].w), SOLAR_VIEW_UNIFORM.atmo_aerial[6].w > 0.5);
  let s_start = max(t_hit.x, 0.0);
  let s_len = max(t_hit.y - s_start, 0.0);
  let s_ds = s_len / f32(sun_steps);
  var tau = vec3<f32>(0.0);
  for (var j: u32 = 0u; j < sun_steps; j = j + 1u) {
    let tp = origin + to_sun * (s_start + (f32(j) + 0.5) * s_ds);
    let th = max(length(tp) - bottom_r, 0.0);
    let t_ext =
      ray_b * exp(-th / hr) +
      vec3<f32>(mie_ext * exp(-th / hm)) +
      oz_b * max(0.0, 1.0 - abs(th - oz_h) / oz_w);
    tau = tau + t_ext * s_ds;
  }
  return exp(-tau);
}
