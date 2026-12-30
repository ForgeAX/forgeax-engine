fn KERNEL_AERIAL_SPHERE_HIT_FN(p: vec3<f32>, d: vec3<f32>, r: f32) -> vec2<f32> {
  let b = dot(p, d);
  let lp = length(p);
  let c = (lp - r) * (lp + r);
  let disc = b * b - c;
  if (disc < 0.0) { return vec2<f32>(-1.0); }
  let root = sqrt(disc);
  return vec2<f32>(-b - root, -b + root);
}
fn KERNEL_AERIAL_SEG_INT_FN(ext: vec3<f32>, dist: f32) -> vec3<f32> {
  let x = ext * dist;
  let reg = (vec3<f32>(1.0) - exp(-x)) / max(ext, vec3<f32>(1e-20));
  return select(reg, dist * (vec3<f32>(1.0) - x * 0.5 + x * x / 6.0), x < vec3<f32>(0.001));
}
fn KERNEL_AERIAL_FN(hdr_in: vec3<f32>, world_pos: vec3<f32>, is_additive: bool) -> vec3<f32> {
  let ap_scale = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[2].z;
  if (ap_scale <= 0.0) {
    return hdr_in;
  }
  let cam = KERNEL_AERIAL_VIEW_UNIFORM.camera_pos_exposure.xyz;
  let to_surface = world_pos - cam;
  let dist = length(to_surface);
  if (dist <= 1e-3) {
    return hdr_in;
  }
  let rd = to_surface / dist;
  let dist_km = dist * 0.001 * ap_scale;
  let bottom_r = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[2].x;
  let top_r = bottom_r + KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[2].y;
#ifdef KERNEL_AERIAL_SUBSURFACE_PVT
  let pvt = select(vec3<f32>(0.0), KERNEL_AERIAL_VIEW_UNIFORM.translated_world_origin.xyz, KERNEL_AERIAL_VIEW_UNIFORM.subsurface_profile_meta.z != 0u);
#else
  let pvt = KERNEL_AERIAL_VIEW_UNIFORM.translated_world_origin.xyz;
#endif
  var origin = (cam - pvt) * 0.001 + vec3<f32>(0.0, bottom_r, 0.0);
  let orig_len = length(origin);
  if (orig_len < bottom_r + 0.001) {
    origin = select(vec3<f32>(0.0, bottom_r + 0.001, 0.0), origin * ((bottom_r + 0.001) / orig_len), orig_len > 1e-4);
  }
  let sun_dir = normalize(KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[0].xyz);
  let sun_int = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[0].w;
  let light_col = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[1].rgb * sun_int;
  let sky_irradiance = light_col;
  let mu = dot(rd, sun_dir);
  let pr = 3.0 * (1.0 + mu * mu) / (16.0 * 3.141592654);
  let g = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[1].w;
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * mu, 1e-4);
  let pm = (1.0 - g2) / (4.0 * 3.141592654 * denom * sqrt(denom));
  let ms = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[2].w;
  let ray_b = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[3].xyz;
  let hr = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[3].w;
  let mie_s = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[4].x;
  let mie_a = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[4].y;
  let hm = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[4].z;
  let exp_s = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[4].w;
  let oz_b = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[5].xyz;
  let oz_h = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[5].w;
  let oz_w = KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[6].x;

  let steps = select(4u, u32(KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[6].z), KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[6].y < 0.0 && KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[6].z > 0.5);
  let sun_steps = select(6u, u32(KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[6].w), KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[6].y < 0.0 && KERNEL_AERIAL_VIEW_UNIFORM.atmo_aerial[6].w > 0.5);
  let ds = dist_km / f32(steps);
  var transmittance = vec3<f32>(1.0);
  var inscatter = vec3<f32>(0.0);
  for (var i: u32 = 0u; i < steps; i = i + 1u) {
    let sp = origin + rd * ((f32(i) + 0.5) * ds);
    let h = max(length(sp) - bottom_r, 0.0);
    let m_r = ray_b * exp(-h / hr);
    let dm = exp(-h / hm);
    let m_s = vec3<f32>(mie_s * dm);
    let m_oz = oz_b * max(0.0, 1.0 - abs(h - oz_h) / oz_w);
    let m_ext = m_r + m_s + vec3<f32>(mie_a * dm) + m_oz;
    var sun_t = vec3<f32>(1.0);
    let g_hit = KERNEL_AERIAL_SPHERE_HIT_FN(sp, sun_dir, bottom_r);
    if (g_hit.x > 0.0 && g_hit.y > 0.0) {
      sun_t = vec3<f32>(0.0);
    } else {
      let t_hit = KERNEL_AERIAL_SPHERE_HIT_FN(sp, sun_dir, top_r);
      if (t_hit.y > 0.0) {
        let s_start = max(t_hit.x, 0.0);
        let s_len = max(t_hit.y - s_start, 0.0);
        let s_ds = s_len / f32(sun_steps);
        var tau = vec3<f32>(0.0);
        for (var j: u32 = 0u; j < sun_steps; j = j + 1u) {
          let tp = sp + sun_dir * (s_start + (f32(j) + 0.5) * s_ds);
          let th = max(length(tp) - bottom_r, 0.0);
          let tdm = exp(-th / hm);
          let text = ray_b * exp(-th / hr) + vec3<f32>((mie_s + mie_a) * tdm) + oz_b * max(0.0, 1.0 - abs(th - oz_h) / oz_w);
          tau = tau + text * s_ds;
        }
        sun_t = exp(-tau);
      }
    }
    let s = (m_r * pr + m_s * pm) * sun_t + (m_r + m_s) * (ms * 0.04);
    inscatter = inscatter + transmittance * s * KERNEL_AERIAL_SEG_INT_FN(m_ext, ds) * sky_irradiance;
    transmittance = transmittance * exp(-m_ext * ds);
  }
  let add_lum = select(inscatter * exp_s * KERNEL_AERIAL_VIEW_UNIFORM.camera_pos_exposure.w, vec3<f32>(0.0), is_additive);
  return hdr_in * transmittance + add_lum;
}